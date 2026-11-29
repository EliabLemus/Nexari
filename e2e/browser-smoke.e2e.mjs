import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { terminateChild } from './browser-smoke-cleanup.mjs';

const cdpUrl = process.env.NEXARI_CHROME_CDP_URL;
if (!cdpUrl) {
  throw new Error('NEXARI_CHROME_CDP_URL is required; provide an explicitly approved isolated Chrome DevTools endpoint.');
}
const parsedCdpUrl = new URL(cdpUrl);
if (parsedCdpUrl.protocol !== 'http:' || parsedCdpUrl.hostname !== '127.0.0.1') {
  throw Object.assign(new Error('NEXARI_CHROME_CDP_URL must be bound only to http://127.0.0.1.'), { code: 'CDP_LOOPBACK_REQUIRED' });
}

const labUrl = 'http://127.0.0.1:4174';
const nonIsolatedLabUrl = 'http://127.0.0.1:4175';
const preview = spawn('npm', ['run', 'preview', '--', '--port', '4174'], {
  detached: true,
  cwd: new URL('../labs/browser-smoke/', import.meta.url),
  stdio: ['ignore', 'pipe', 'pipe'],
});
const nonIsolatedPreview = spawn('npm', ['run', 'preview', '--', '--port', '4175'], {
  detached: true,
  cwd: new URL('../labs/browser-smoke/', import.meta.url),
  env: { ...process.env, NEXARI_LAB_ISOLATION: 'off' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let previewOutput = '';
preview.stdout.on('data', (chunk) => { previewOutput += chunk; });
preview.stderr.on('data', (chunk) => { previewOutput += chunk; });
nonIsolatedPreview.stdout.on('data', (chunk) => { previewOutput += chunk; });
nonIsolatedPreview.stderr.on('data', (chunk) => { previewOutput += chunk; });
let browser;

try {
  await waitFor(() => fetch(labUrl).then((response) => response.ok));
  await waitFor(() => fetch(nonIsolatedLabUrl).then((response) => response.ok));
  const version = await (await fetch(new URL('/json/version', parsedCdpUrl))).json();
  browser = new WebSocket(version.webSocketDebuggerUrl);
  await once(browser, 'open');
  let nextId = 0;
  const pending = new Map();
  browser.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    message.error ? request.reject(new Error(message.error.message)) : request.resolve(message.result);
  });
  const command = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    browser.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
  const sessionCommand = (method, params = {}) => command(method, params, sessionId);
  const evaluate = async (expression, awaitPromise = false) => {
    const result = await sessionCommand('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  };

  await sessionCommand('Page.enable');
  await sessionCommand('Page.navigate', { url: nonIsolatedLabUrl });
  const isolationFailed = await waitFor(() => evaluate(`document.querySelector('#status')?.dataset.state === 'isolation-failed'`));
  assert.equal(isolationFailed, true, `non-isolated browser lab must fail closed before booting a guest:\n${previewOutput}`);
  assert.equal(await evaluate('crossOriginIsolated'), false, 'the negative browser proof must run without cross-origin isolation');
  assert.equal(await evaluate(`document.querySelector('#status')?.dataset.errorCode`), 'ISOLATION_REQUIRED', 'the host must surface the typed isolation failure');
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.isolationAdapterProof`),
    'adapter-rejected-before-sdk-load',
    'the negative browser proof must invoke the actual adapter and reject before loading the Vivari SDK',
  );
  assert.equal(
    await evaluate(`performance.getEntriesByType('resource').some(({ name }) => /\\/assets\\/dist-/.test(new URL(name).pathname))`),
    false,
    'a non-isolated browser context must not load the dynamically imported Vivari SDK chunk',
  );

  await sessionCommand('Page.navigate', { url: labUrl });
  const ready = await waitFor(() => evaluate(`document.querySelector('#status')?.dataset.state === 'ready'`), 120_000);
  assert.equal(ready, true, `browser lab never reached server-ready state:\n${previewOutput}`);
  assert.equal(await evaluate('crossOriginIsolated'), true, 'guest runtime must start only in an isolated browser context');
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.selfHostedPreviewOriginProof`),
    new URL(labUrl).origin,
    'the browser lab must pass its controlled self-hosted origin through the adapter to the owned Vivari boot seam',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.credentiallessCoepProof`),
    'accepted-and-torn-down',
    'credentialless COEP must boot and tear down through the actual isolated browser adapter before the primary runtime starts',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.bootOptionsProof`),
    'workdirName-forwardPreviewErrors-accepted',
    'valid WebContainer boot options must boot and tear down through the actual isolated browser adapter before the primary runtime starts',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.abortedBootProof`),
    'boot-aborted-terminated-before-fresh-runtime',
    'a caller-aborted boot of the pinned Vivari adapter must terminate cleanly before the next fresh browser runtime boots',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.fsInstanceIsolation`),
    'fresh-before-write',
    'a newly booted Vivari runtime must not inherit a filesystem marker from a prior runtime instance',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.workdirProof`),
    'root-cwd-observed',
    'the owned adapter must expose a stable workdir that a real guest process observes as its cwd',
  );
  const resourceOrigins = await evaluate(`Array.from(new Set(performance.getEntriesByType('resource').map(({ name }) => new URL(name).origin)))`);
  assert.deepEqual(resourceOrigins, [new URL(labUrl).origin], 'browser runtime assets must load only from the controlled lab origin');
  assert.equal(await evaluate(`document.querySelector('#preview')?.hidden`), false, 'preview must be visible only after server-ready');
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.serverReadyResponseProof`),
    'response-200-before-preview',
    'server-ready must not expose a preview until the host has observed a usable in-VM HTTP response',
  );
  assert.match(await evaluate(`document.querySelector('#preview')?.src`), /^http:\/\//, 'preview must have a runtime URL');
  const previewResponse = await evaluate(`fetch(document.querySelector('#preview').src).then(async (response) => ({
      status: response.status,
      body: await response.text(),
    }))`, true);
  assert.equal(previewResponse.status, 200, 'the preview URL must return an in-VM 200 response through the controlled lab origin');
  assert.match(previewResponse.body, /Nexari runtime preview OK/, 'the preview response must retain the in-VM server payload after the owned preview instrumentation');
  assert.equal(
    await waitFor(() => evaluate(`document.querySelector('#status')?.dataset.previewDiagnosticsProof === 'same-origin-error-forwarded'`)),
    true,
    'the opt-in preview relay must inject its capture script and forward a same-origin preview error to the host',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.fsProof`),
    'write-read-readdir-rm-readdir',
    'the owned Vivari filesystem bridge must complete a text CRUD round-trip before the server starts',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.fsWatchProof`),
    'path-watch-write-event-close',
    'the owned Vivari filesystem bridge must report a path watch event and allow the watcher to close before the server starts',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.fsBinaryProof`),
    'write-bytes-read-bytes-rm',
    'the owned Vivari filesystem bridge must round-trip binary payloads byte-for-byte before the server starts',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.fsMkdirProof`),
    'mkdir-p-readdir-write-rm-recursive-readdir',
    'the owned Vivari filesystem bridge must create, populate, and recursively remove a nested directory before the server starts',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.fsExportProof`),
    'export-byte-exact-truncated-false',
    'the owned Vivari export bridge must round-trip mounted files byte-exact without truncation before the server starts',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.fsExportNestedProof`),
    'nested-path-byte-exact',
    'the owned Vivari export bridge must recursively preserve a nested project file byte-exact before the server starts',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.capabilitiesProof`),
    'native_addons-docker-tcp_remote-udp-ssh-linux_binary-permission_changes-symlinks-text_search-unsupported-interactive_terminal-experimental-filesystem_watch-experimental',
    'the browser lab must explicitly disclose unsupported native, permission-change and symlink capabilities while interactive terminal and filesystem watching remain experimental',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.interactiveTerminalCapabilityProof`),
    'experimental',
    'the browser lab must disclose the interactive terminal as experimental only once its browser terminal proof passes',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.stdinProof`),
    'written-echoed',
    'the owned Vivari process bridge must round-trip stdin through a real browser guest before the server starts',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.stdinExitProof`),
    'zero',
    'the stdin probe must terminate successfully after the host closes its writer',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.processOptionsProof`),
    'cwd-env-args-exit',
    'the owned Vivari process bridge must apply cwd, environment variables and arguments before the server starts',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.npmSpawnProof`),
    'real-npm-run-cwd-env-args-exit',
    'the owned Vivari process bridge must lazy-load and execute the real vendored npm CLI with guest cwd, environment and arguments observable before the server starts',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.npmExitProof`),
    'zero',
    'the real vendored npm CLI must complete its inert local package script successfully',
  );
  assert.match(
    await evaluate(`document.querySelector('#output')?.textContent`),
    /NEXARI_NPM_PROOF=\{"cwd":"\/","option":"nexari-npm-option","args":\["nexari-npm-argument"\]\}/,
    'the browser DOM must retain falsifiable real npm guest output rather than a host-side imitation',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.shellSpawnProof`),
    'printf-exit-0-exact-stdout',
    'the owned Vivari process bridge must prove the guest shell (printf) positively in the browser',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.wc006InteractiveStdinProof`),
    'prompt-synced-open-stdin-executed',
    'the guest shell REPL must execute keystrokes delivered over a never-closed interactive stdin after its prompt is observed',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.wc006InteractiveMergedProof`),
    'stderr-tagged-interleaved-merged',
    'the interactive shell must deliver a stream-tagged stderr chunk interleaved in the merged output view',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.wc006InteractiveKillProof`),
    'killed-exited-merged-closed',
    'a killed interactive shell must settle a numeric exit and close its merged output stream',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.wc006TtyDimsProof`),
    'spawn-terminal-80x24',
    'a real guest node process must observe its 80x24 spawn terminal on the runtime streams before any resize',
  );
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.wc006ResizeProof`),
    'sigwinch-ack-100x30',
    'a live resize to 100x30 must be acknowledged by the guest node process through its SIGWINCH handler',
  );
  assert.match(
    await evaluate(`document.querySelector('#status')?.dataset.portOpen`),
    /^3111:\/preview\/3111\/$/,
    'the owned Vivari port-open event must reach the host with its controlled-origin preview path',
  );
  const previewUrl = await evaluate(`document.querySelector('#preview')?.src`);
  const runtimeId = await evaluate(`document.querySelector('#status')?.dataset.runtimeId`);
  const cancellationRecovered = await waitFor(() => evaluate(
    `document.querySelector('#status')?.dataset.killProof === 'killed-exited-output-closed-respawn-ok'`,
  ));
  assert.equal(
    cancellationRecovered,
    true,
    'the host must kill a stalled guest process, observe its exit and closed output, then spawn a new process without disturbing preview availability',
  );
  const postCancellationPreview = await evaluate(`fetch(document.querySelector('#preview').src).then(async (response) => ({ status: response.status, body: await response.text() }))`, true);
  assert.equal(postCancellationPreview.status, 200, 'cancelling a stalled guest process must not disturb the ready preview route');
  assert.match(postCancellationPreview.body, /Nexari runtime preview OK/, 'the ready preview response must retain its in-VM payload after cancellation');
  await evaluate('window.__nexariProvePreviewRecovery?.()', true);
  const previewRecovered = await waitFor(() => evaluate(
    `document.querySelector('#status')?.dataset.previewRecoveryProof === 'killed-port-close-respawn-server-ready-fetch-200'`,
  ));
  assert.equal(
    previewRecovered,
    true,
    'a live preview server must report its port close, then recover with a fresh server-ready response without tearing down the runtime',
  );

  await evaluate(`(() => {
    const preview = document.querySelector('#preview');
    const removeAttribute = preview.removeAttribute.bind(preview);
    let sourceClears = 0;
    preview.removeAttribute = (name) => {
      if (name === 'src') sourceClears++;
      return removeAttribute(name);
    };
    window.__nexariPreviewSourceClears = () => sourceClears;
  })()`);
  await evaluate(`document.querySelector('#teardown')?.click()`);
  const terminated = await waitFor(() => evaluate(`document.querySelector('#status')?.dataset.state === 'terminated'`));
  assert.equal(terminated, true, 'teardown must reach the terminated state');
  assert.equal(await evaluate(`document.querySelector('#status')?.dataset.runtimeId`), undefined, 'teardown must not leave the terminated runtime identity visible to the host');
  assert.equal(await evaluate(`document.querySelector('#preview')?.hasAttribute('src')`), false, 'teardown must clear the preview URL');
  assert.equal(await evaluate(`document.querySelector('#preview')?.hidden`), true, 'teardown must hide the preview');
  assert.equal(await evaluate(`window.__nexariPreviewSourceClears?.()`), 2, 'the adapter must clear the preview before the lab failure-safety fallback');
  const portClosed = await waitFor(() => evaluate(`document.querySelector('#status')?.dataset.portClose === '3111:/preview/3111/'`));
  assert.equal(
    portClosed,
    true,
    'teardown must forward the owned Vivari port-close event before the preview route disappears',
  );
  const previewRouteClosed = await waitFor(() => evaluate(`fetch(${JSON.stringify(previewUrl)}).then(async (response) =>
    !(response.status === 200 && await response.text() === 'Nexari runtime preview OK')
  ).catch(() => true)`, true));
  assert.equal(previewRouteClosed, true, 'teardown must stop serving the stale preview route');
  const processExited = await waitFor(() => evaluate(`document.querySelector('#status')?.dataset.exitCode !== undefined`));
  assert.equal(processExited, true, 'teardown must settle the spawned process exit');
  assert.match(await evaluate(`document.querySelector('#status')?.dataset.exitCode`), /^-?\d+$/, 'teardown must expose a numeric process exit code');
  const outputClosed = await waitFor(() => evaluate(`document.querySelector('#status')?.dataset.outputClosed === 'true'`));
  assert.equal(outputClosed, true, 'teardown must close process output so terminal consumers cannot hang');

  const terminatedLifecycleProof = await waitFor(() => evaluate(`document.querySelector('#status')?.dataset.terminatedLifecycleProof === 'repeat-teardown-boot-fs-spawn-torn-down'`), 10_000);
  assert.equal(terminatedLifecycleProof, true, 'repeat teardown must resolve idempotently and boot, filesystem writes and spawn must reject typed TORN_DOWN after termination');

  assert.equal(await evaluate(`document.querySelector('#reboot')?.disabled`), false, 'a terminated runtime must allow the lab host to create a fresh isolated runtime');
  await evaluate(`document.querySelector('#reboot')?.click()`);
  const rebooted = await waitFor(() => evaluate(`document.querySelector('#status')?.dataset.state === 'ready'`), 120_000);
  assert.equal(
    rebooted,
    true,
    `a fresh runtime must reach server-ready after the prior runtime is torn down; state=${await evaluate(`document.querySelector('#status')?.dataset.state`)} status=${await evaluate(`document.querySelector('#status')?.textContent`)}`,
  );
  const rebootPreviewUrl = await evaluate(`document.querySelector('#preview')?.src`);
  const rebootRuntimeId = await evaluate(`document.querySelector('#status')?.dataset.runtimeId`);
  assert.notEqual(rebootRuntimeId, runtimeId, 'a reboot must create a distinct Vivari runtime instance');
  assert.equal(
    await evaluate(`document.querySelector('#status')?.dataset.fsInstanceIsolation`),
    'fresh-before-write',
    'the rebooted Vivari runtime must start without the prior instance filesystem marker',
  );
  assert.equal(rebootPreviewUrl, previewUrl, 'the controlled-origin preview route is port-addressed and must remain stable across fresh runtime instances');
  const rebootPreviewResponse = await evaluate(`fetch(document.querySelector('#preview').src).then(async (response) => ({ status: response.status, body: await response.text() }))`, true);
  assert.equal(rebootPreviewResponse.status, 200, 'a rebooted runtime preview must serve a fresh in-VM response');
  assert.match(rebootPreviewResponse.body, /Nexari runtime preview OK/, 'the rebooted preview response must retain its in-VM payload after instrumentation');

  await command('Target.closeTarget', { targetId });
  browser.close();
  console.log('browser lab E2E: PASS (ready server preview followed by safe teardown)');
} finally {
  browser?.close();
  await Promise.all([
    terminateChild(preview),
    terminateChild(nonIsolatedPreview),
  ]);
}

async function waitFor(check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return true;
    } catch {
      // The local preview server and browser target start asynchronously.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

function once(target, event) {
  return new Promise((resolve, reject) => {
    target.addEventListener(event, resolve, { once: true });
    target.addEventListener('error', () => reject(new Error(`CDP socket error while waiting for ${event}`)), { once: true });
  });
}
