'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createServer } = require('node:net');
const { setTimeout: wait } = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const GIF_BASE64 = 'R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBDwABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7';
const GIF_BYTES = Buffer.from(GIF_BASE64, 'base64');

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

async function waitForHealth(url, child) {
  let lastError;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (child.exitCode !== null) {
      throw new Error('Server exited before becoming healthy. Exit code: ' + child.exitCode);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return response.json();
    } catch (error) {
      lastError = error;
    }
    await wait(250);
  }
  throw new Error('Server did not become healthy in time. ' + (lastError ? lastError.message : ''));
}

test('server, GIF decoder, upload, preview assets and export smoke checks', async (t) => {
  const port = await getFreePort();
  const baseUrl = 'http://127.0.0.1:' + port;
  const uploadsRoot = path.join(ROOT, 'uploads');
  const uploadIds = [];
  const exportIds = [];

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {...process.env, PORT: String(port), NODE_ENV: 'test'},
    stdio: 'ignore',
  });

  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await Promise.race([exited, wait(3000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    for (const id of [...uploadIds, ...exportIds]) {
      fs.rmSync(path.join(uploadsRoot, id), {recursive: true, force: true});
    }
  });

  const health = await waitForHealth(baseUrl + '/api/health', child);
  assert.equal(health.status, 'ok');

  const homeResponse = await fetch(baseUrl + '/');
  assert.equal(homeResponse.status, 200);
  const html = await homeResponse.text();
  assert.match(html, /<script type="module" src="\/js\/app\.js"><\/script>/);
  assert.match(html, /id="terminalOutput"/);

  const converterResponse = await fetch(baseUrl + '/js/converter.js');
  assert.equal(converterResponse.status, 200);
  const converterSource = await converterResponse.text();
  assert.match(converterSource, /https:\/\/esm\.sh\/gifuct-js@2\.1\.2/);

  // Verify the same pinned decoder API against a real two-frame GIF fixture.
  const gifuct = require('gifuct-js');
  const gifArrayBuffer = GIF_BYTES.buffer.slice(
    GIF_BYTES.byteOffset,
    GIF_BYTES.byteOffset + GIF_BYTES.byteLength
  );
  const parsedGif = gifuct.parseGIF(gifArrayBuffer);
  const decodedFrames = gifuct.decompressFrames(parsedGif, true);
  assert.equal(decodedFrames.length, 2);
  assert.ok(decodedFrames[0].patch.length > 0);

  // Upload the GIF and retrieve the exact bytes from the session URL.
  const form = new FormData();
  form.append('gif', new Blob([GIF_BYTES], {type: 'image/gif'}), 'two-frame.gif');
  const uploadResponse = await fetch(baseUrl + '/api/upload', {method: 'POST', body: form});
  assert.equal(uploadResponse.status, 201);
  const upload = await uploadResponse.json();
  uploadIds.push(upload.sessionId);
  assert.equal(upload.originalName, 'two-frame.gif');
  assert.equal(upload.size, GIF_BYTES.length);

  const sourceResponse = await fetch(baseUrl + upload.fileUrl);
  assert.equal(sourceResponse.status, 200);
  assert.match(sourceResponse.headers.get('content-type') || '', /image\/gif/);
  assert.deepEqual(Buffer.from(await sourceResponse.arrayBuffer()), GIF_BYTES);

  // Invalid MIME and invalid GIF signatures must be rejected.
  const wrongMime = new FormData();
  wrongMime.append('gif', new Blob([GIF_BYTES], {type: 'application/octet-stream'}), 'wrong-mime.gif');
  const wrongMimeResponse = await fetch(baseUrl + '/api/upload', {method: 'POST', body: wrongMime});
  assert.equal(wrongMimeResponse.status, 422);

  const fakeGif = new FormData();
  fakeGif.append('gif', new Blob([Buffer.from('not-a-gif')], {type: 'image/gif'}), 'fake.gif');
  const fakeGifResponse = await fetch(baseUrl + '/api/upload', {method: 'POST', body: fakeGif});
  assert.equal(fakeGifResponse.status, 422);

  const deleteResponse = await fetch(baseUrl + '/api/upload/' + upload.sessionId, {method: 'DELETE'});
  assert.equal(deleteResponse.status, 200);
  const expiredSource = await fetch(baseUrl + upload.fileUrl);
  assert.equal(expiredSource.status, 404);

  // Prepare server-side TXT, JSON and Bash exports.
  const frames = [
    {ascii: 'FRAME ONE\nLINE TWO', delay: 100},
    {ascii: 'FRAME TWO', delay: 150},
  ];
  const prepareResponse = await fetch(baseUrl + '/api/export/prepare', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      frames,
      meta: {gifName: 'two-frame.gif', asciiWidth: 20, fps: 10, densityPreset: 'standard'},
    }),
  });
  assert.equal(prepareResponse.status, 201);
  const prepared = await prepareResponse.json();
  exportIds.push(prepared.exportSessionId);

  const txtResponse = await fetch(baseUrl + prepared.files.txt);
  assert.equal(txtResponse.status, 200);
  assert.match(await txtResponse.text(), /FRAME ONE/);
  assert.match(txtResponse.headers.get('content-disposition') || '', /attachment/);

  const jsonResponse = await fetch(baseUrl + prepared.files.json);
  assert.equal(jsonResponse.status, 200);
  const jsonExport = await jsonResponse.json();
  assert.equal(jsonExport.frames.length, 2);
  assert.equal(jsonExport.frames[1].ascii, 'FRAME TWO');

  const bashResponse = await fetch(baseUrl + prepared.files.sh);
  assert.equal(bashResponse.status, 200);
  const bashScript = await bashResponse.text();
  assert.match(bashScript, /TOTAL_FRAMES=2/);
  const bashCheck = spawnSync('bash', ['-n'], {input: bashScript, encoding: 'utf8'});
  if (!bashCheck.error || bashCheck.error.code !== 'ENOENT') {
    assert.equal(bashCheck.status, 0, bashCheck.stderr || 'Generated Bash script failed syntax validation.');
  } else {
    t.diagnostic('Bash is not installed; skipped the optional Bash syntax check.');
  }

  const invalidExport = await fetch(baseUrl + '/api/export/prepare', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({frames: [{ascii: 'bad', delay: -1}]}),
  });
  assert.equal(invalidExport.status, 400);

  const unknownApi = await fetch(baseUrl + '/api/unknown');
  assert.equal(unknownApi.status, 404);
  assert.match(unknownApi.headers.get('content-type') || '', /application\/json/);
});
