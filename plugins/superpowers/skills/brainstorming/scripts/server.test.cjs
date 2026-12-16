'use strict';

// Tests for the brainstorm companion server's file serving.
//
// The /files/ route serves screens the agent writes into the content
// directory. A request must never be able to name a file outside that
// directory, so the tests below cover the two ways that could happen:
// a traversal sequence in the request path, and a symlink inside the content
// directory that points somewhere else.
//
// Run with: node --test plugins/superpowers/skills/brainstorming/scripts/

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { listServableFiles } = require('./server.cjs');

const SERVER = path.join(__dirname, 'server.cjs');
const HOST = '127.0.0.1';

// A content directory holding the shapes the route has to cope with.
function makeContentDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainstorm-test-'));
  const content = path.join(root, 'content');
  fs.mkdirSync(content);

  fs.writeFileSync(path.join(content, 'screen.html'), '<h1>screen</h1>');
  fs.writeFileSync(path.join(content, 'notes.txt'), 'plain notes');

  // A secret outside the content directory, for the traversal and symlink
  // tests to try to reach.
  fs.writeFileSync(path.join(root, 'secret.txt'), 'TOP SECRET');

  // A symlink inside the content directory pointing out of it.
  fs.symlinkSync(path.join(root, 'secret.txt'), path.join(content, 'escape.txt'));

  // A symlink inside the content directory pointing back into it.
  fs.symlinkSync(path.join(content, 'screen.html'), path.join(content, 'alias.html'));

  // A subdirectory: a directory is not a file.
  fs.mkdirSync(path.join(content, 'subdir'));

  return { root, content };
}

test('listServableFiles lists only regular files in the content directory', () => {
  const { content } = makeContentDir();
  const names = listServableFiles(content).map(f => f.name).sort();

  assert.deepStrictEqual(names, ['notes.txt', 'screen.html']);
});

test('listServableFiles returns canonical paths inside the content directory', () => {
  const { content } = makeContentDir();
  const root = fs.realpathSync(content);

  for (const file of listServableFiles(content)) {
    assert.ok(file.path.startsWith(root + path.sep), `${file.path} is inside ${root}`);
    assert.strictEqual(path.dirname(file.path), root);
  }
});

test('listServableFiles excludes symlinks that point out of the content directory', () => {
  const { content } = makeContentDir();
  const names = listServableFiles(content).map(f => f.name);

  assert.ok(!names.includes('escape.txt'), 'symlink out of the directory is not servable');
});

test('listServableFiles excludes symlinks that point back into the content directory', () => {
  const { content } = makeContentDir();
  const names = listServableFiles(content).map(f => f.name);

  assert.ok(!names.includes('alias.html'), 'symlink is not servable');
});

test('listServableFiles excludes directories', () => {
  const { content } = makeContentDir();
  const names = listServableFiles(content).map(f => f.name);

  assert.ok(!names.includes('subdir'), 'directory is not servable');
});

test('listServableFiles returns nothing for a missing directory', () => {
  assert.deepStrictEqual(listServableFiles('/nonexistent/brainstorm/content'), []);
});

// --- End to end over HTTP ---

// Start the server on a random port and resolve once it reports its URL.
function startServer(contentDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env: {
        ...process.env,
        BRAINSTORM_DIR: path.dirname(contentDir),
        BRAINSTORM_HOST: HOST,
        // Port 0 lets the OS pick a free port, so two servers never collide.
        BRAINSTORM_PORT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('server did not start:\n' + out));
    }, 10000);

    child.stdout.on('data', chunk => {
      out += chunk.toString();
      for (const line of out.split('\n')) {
        if (!line.includes('server-started')) continue;
        clearTimeout(timer);
        const info = JSON.parse(line);
        resolve({
          port: info.port,
          stop: () => child.kill('SIGKILL'),
        });
        return;
      }
    });
    child.stderr.on('data', chunk => { out += chunk.toString(); });
    child.on('exit', code => {
      clearTimeout(timer);
      reject(new Error(`server exited with ${code}:\n` + out));
    });
  });
}

function get(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: HOST, port, path: urlPath }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

test('the /files/ route serves a file from the content directory', async () => {
  const { content } = makeContentDir();
  const server = await startServer(content);
  try {
    const res = await get(server.port, '/files/screen.html');
    assert.strictEqual(res.status, 200);
    assert.match(res.body, /screen/);
  } finally {
    server.stop();
  }
});

test('the root route still serves the waiting page for an empty content directory', async () => {
  const { content } = makeContentDir();
  fs.rmSync(path.join(content, 'screen.html'));
  fs.rmSync(path.join(content, 'notes.txt'));
  const server = await startServer(content);
  try {
    const res = await get(server.port, '/');
    assert.strictEqual(res.status, 200);
    assert.match(res.body, /Waiting for the agent/);
  } finally {
    server.stop();
  }
});

test('a dangling symlink in the content directory does not crash the server', async () => {
  const { content } = makeContentDir();
  // alias.html points at screen.html; removing the target leaves it dangling.
  fs.rmSync(path.join(content, 'screen.html'));
  const server = await startServer(content);
  try {
    const res = await get(server.port, '/');
    assert.strictEqual(res.status, 200);
    assert.match(res.body, /Waiting for the agent/);
  } finally {
    server.stop();
  }
});

test('a screen that cannot be read does not crash the server', async () => {
  const { content } = makeContentDir();
  const server = await startServer(content);
  try {
    // The root route lists the newest screen and then reads it. A file that
    // stats fine but cannot be read puts the read in the failure state the
    // reviewer flagged, without depending on a timing race.
    fs.chmodSync(path.join(content, 'screen.html'), 0o000);
    const res = await get(server.port, '/');
    assert.strictEqual(res.status, 200);
    assert.match(res.body, /Waiting for the agent/);
  } finally {
    server.stop();
  }
});

test('the /files/ route ignores the query string', async () => {
  const { content } = makeContentDir();
  const server = await startServer(content);
  try {
    const res = await get(server.port, '/files/screen.html?cache=0');
    assert.strictEqual(res.status, 200);
    assert.match(res.body, /screen/);
  } finally {
    server.stop();
  }
});

test('the /files/ route refuses a traversal out of the content directory', async () => {
  const { content } = makeContentDir();
  const server = await startServer(content);
  try {
    for (const attempt of [
      '/files/../secret.txt',
      '/files/../../secret.txt',
      '/files/subdir/../../secret.txt',
      '/files/%2e%2e/secret.txt',
      '/files/..%2fsecret.txt',
      '/files/....//secret.txt',
    ]) {
      const res = await get(server.port, attempt);
      assert.strictEqual(res.status, 404, `${attempt} is refused`);
      assert.ok(!res.body.includes('TOP SECRET'), `${attempt} leaks nothing`);
    }
  } finally {
    server.stop();
  }
});

test('the /files/ route refuses a symlink out of the content directory', async () => {
  const { content } = makeContentDir();
  const server = await startServer(content);
  try {
    const res = await get(server.port, '/files/escape.txt');
    assert.strictEqual(res.status, 404);
    assert.ok(!res.body.includes('TOP SECRET'), 'the symlink target is not served');
  } finally {
    server.stop();
  }
});

test('the /files/ route refuses a directory', async () => {
  const { content } = makeContentDir();
  const server = await startServer(content);
  try {
    const res = await get(server.port, '/files/subdir');
    assert.strictEqual(res.status, 404);
  } finally {
    server.stop();
  }
});

test('the /files/ route refuses an empty name', async () => {
  const { content } = makeContentDir();
  const server = await startServer(content);
  try {
    for (const attempt of ['/files/', '/files', '/files/.', '/files/..']) {
      const res = await get(server.port, attempt);
      assert.strictEqual(res.status, 404, `${attempt} is refused`);
    }
  } finally {
    server.stop();
  }
});
