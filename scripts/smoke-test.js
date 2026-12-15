const { spawn } = require('child_process');
const http = require('http');

const port = 3187;
const base = `http://127.0.0.1:${port}`;
const fakeWorkerPort = 3188;
const fakeWorker = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/status' && req.method === 'GET') {
        return res.end(JSON.stringify({ available: true }));
    }
    if (req.url === '/api/sessions' && req.method === 'GET') {
        return res.end('[]');
    }
    if (req.url === '/api/generate-pair' && req.method === 'POST') {
        if (req.headers['x-worker-secret'] !== 'ci-worker-secret') {
            res.statusCode = 401;
            return res.end(JSON.stringify({ success: false, error: 'unauthorized' }));
        }
        const payload = JSON.parse(body || '{}');
        if (!/^\\d{7,15}$/.test(payload.numero || '')) {
            res.statusCode = 400;
            return res.end(JSON.stringify({ success: false, error: 'invalid_number' }));
        }
        return res.end(JSON.stringify({ success: true, code: 'TEST-PAIR-CODE' }));
    }
    if (req.url === '/api/disconnect' && req.method === 'POST') {
        return res.end(JSON.stringify({ success: true, ok: true }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not_found' }));
});
fakeWorker.listen(fakeWorkerPort, '127.0.0.1');
const child = spawn(process.execPath, ['index.js'], {
    env: {
        ...process.env,
        PORT: String(port),
        SERVER_PORT: String(port),
        OWNER_CODE: 'ci-owner-code',
        WORKER_SECRET: 'ci-worker-secret',
        WORKER_BASE_URL: `http://127.0.0.1:${fakeWorkerPort}`
    },
    stdio: ['ignore', 'pipe', 'pipe']
});

let logs = '';
child.stdout.on('data', chunk => { logs += chunk.toString(); });
child.stderr.on('data', chunk => { logs += chunk.toString(); });

async function request(path, options) {
    const response = await fetch(base + path, options);
    const body = await response.text();
    let data;
    try { data = JSON.parse(body); } catch { data = body; }
    return { response, data };
}

async function waitForServer() {
    for (let attempt = 0; attempt < 40; attempt++) {
        if (child.exitCode !== null) throw new Error('App exited before becoming healthy.');
        try {
            const { response, data } = await request('/health');
            if (response.ok && data.ok) return;
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error('App did not become healthy in time.');
}

async function main() {
    try {
        await waitForServer();

        const home = await request('/');
        if (!home.response.ok || !String(home.data).includes('Free Bug Bot')) {
            throw new Error('Web home page did not load.');
        }

        for (const route of ['/owner', '/admin']) {
            const page = await request(route);
            if (!page.response.ok || !String(page.data).includes('Owner code')) {
                throw new Error(`Owner page failed at ${route}.`);
            }
        }

        const status = await request('/api/status');
        if (!status.response.ok || status.data.available !== true) {
            throw new Error('Worker status route failed.');
        }

        const stats = await request('/api/stats');
        if (!stats.response.ok || stats.data.online !== 0) {
            throw new Error('Local worker stats route failed.');
        }

        const paired = await request('/api/paired-list');
        if (!paired.response.ok || !Array.isArray(paired.data.numbers)) {
            throw new Error('Paired-list route failed.');
        }

        const login = await request('/api/owner/verify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: 'ci-owner-code' })
        });
        if (!login.response.ok || !login.data.token) {
            throw new Error('Owner login did not issue a token.');
        }

        const ownerSessions = await request('/api/owner/sessions', {
            headers: { Authorization: `Bearer ${login.data.token}` }
        });
        if (!ownerSessions.response.ok || !Array.isArray(ownerSessions.data.numbers)) {
            throw new Error('Authenticated owner sessions route failed.');
        }

        const validPair = await request('/api/pair', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ number: '255712345678' })
        });
        if (!validPair.response.ok || validPair.data.code !== 'TEST-PAIR-CODE') {
            throw new Error(`Web-to-worker pairing request failed: HTTP ${validPair.response.status} ${JSON.stringify(validPair.data)}`);
        }

        const invalidPair = await request('/api/pair', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ number: '12' })
        });
        if (invalidPair.response.status !== 400) {
            throw new Error('Pair endpoint validation failed.');
        }

        process.stdout.write('PASS: app startup, Web pages, local worker routing, stats, and owner API.\\n');
    } finally {
        child.kill('SIGTERM');
        fakeWorker.close();
    }
}

main().catch(error => {
    process.stderr.write(`${error.message}\\n${logs}`);
    process.exitCode = 1;
});
