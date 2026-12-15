const crypto = require('crypto');

const OWNER_CODE = process.env.OWNER_CODE || '';
const OWNER_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function cleanNumber(raw) {
    return String(raw || '').replace(/[^0-9]/g, '');
}

module.exports = function setupApiRoutes(app) {
    const WORKER_SECRET = app.locals.workerSecret || process.env.WORKER_SECRET || '';
    const OWNER_TOKEN_SECRET = app.locals.ownerTokenSecret || process.env.OWNER_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
    const WORKER_SERVERS = (process.env.WORKER_SERVERS || app.locals.workerBaseUrl || '')
        .split(',')
        .map(value => value.trim().replace(/\/$/, ''))
        .filter(Boolean);

    async function requestJson(url, options = {}, timeoutMs = 6000) {
        const response = await fetch(url, {
            ...options,
            signal: AbortSignal.timeout(timeoutMs)
        });
        const data = await response.json().catch(() => ({}));
        return { response, data };
    }

    async function findAvailableWorker() {
        const checks = await Promise.all(WORKER_SERVERS.map(async base => {
            try {
                const { response, data } = await requestJson(`${base}/api/status`, {}, 4000);
                return response.ok && data.available ? base : null;
            } catch {
                return null;
            }
        }));
        return checks.find(Boolean) || null;
    }

    async function getAllSessions() {
        const results = await Promise.all(WORKER_SERVERS.map(async base => {
            try {
                const { response, data } = await requestJson(`${base}/api/sessions`, {}, 5000);
                return response.ok && Array.isArray(data) ? data : [];
            } catch {
                return [];
            }
        }));
        return results.flat();
    }

    function issueOwnerToken() {
        const expires = Date.now() + OWNER_TOKEN_TTL_MS;
        const signature = crypto.createHmac('sha256', OWNER_TOKEN_SECRET)
            .update(String(expires))
            .digest('hex');
        return `${expires}.${signature}`;
    }

    function verifyOwnerToken(token) {
        if (typeof token !== 'string') return false;
        const [expiresText, signature, ...extra] = token.split('.');
        if (extra.length || !/^\d+$/.test(expiresText || '') || !/^[a-f0-9]{64}$/i.test(signature || '')) return false;
        if (Number(expiresText) < Date.now()) return false;

        const expected = crypto.createHmac('sha256', OWNER_TOKEN_SECRET)
            .update(expiresText)
            .digest();
        const supplied = Buffer.from(signature, 'hex');
        return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
    }

    function requireOwner(req, res, next) {
        const authorization = req.headers.authorization || '';
        const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
        if (!verifyOwnerToken(token)) return res.status(401).json({ error: 'unauthorized' });
        next();
    }

    app.post('/api/pair', async (req, res) => {
        const number = cleanNumber(req.body?.number);
        if (number.length < 7 || number.length > 15) {
            return res.status(400).json({ success: false, error: 'invalid_number' });
        }
        if (!WORKER_SECRET || WORKER_SERVERS.length === 0) {
            return res.status(503).json({ success: false, error: 'worker_not_configured' });
        }

        const workerBase = await findAvailableWorker();
        if (!workerBase) {
            return res.status(503).json({ success: false, error: 'no_server_available' });
        }

        try {
            const { response, data } = await requestJson(`${workerBase}/api/generate-pair`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-worker-secret': WORKER_SECRET
                },
                body: JSON.stringify({ numero: number })
            }, 25000);

            if (!response.ok || !data.success) {
                return res.status(response.status >= 400 ? response.status : 400)
                    .json({ success: false, error: data.error || 'pairing_failed' });
            }
            return res.json({ success: true, code: data.code || null });
        } catch {
            return res.status(502).json({ success: false, error: 'worker_unreachable' });
        }
    });

    app.get('/api/my-numbers', async (req, res) => {
        const requested = String(req.query.numbers || '')
            .split(',')
            .map(cleanNumber)
            .filter(Boolean);
        if (requested.length === 0) return res.json({ numbers: [] });

        const sessions = await getAllSessions();
        const numbers = requested.map(numero =>
            sessions.find(session => cleanNumber(session.numero) === numero) ||
            { numero, status: 'disconnected' }
        );
        return res.json({ numbers });
    });

    app.post('/api/disconnect', async (req, res) => {
        const number = cleanNumber(req.body?.number);
        if (!number) return res.status(400).json({ success: false, error: 'invalid_number' });

        const results = await Promise.allSettled(WORKER_SERVERS.map(base =>
            requestJson(`${base}/api/disconnect`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ numero: number })
            }, 8000)
        ));
        const success = results.some(result =>
            result.status === 'fulfilled' &&
            result.value.response.ok &&
            (result.value.data.success === true || result.value.data.ok === true)
        );
        if (!success) return res.status(502).json({ success: false, error: 'disconnect_failed' });
        return res.json({ success: true });
    });

    app.get('/api/stats', async (req, res) => {
        const sessions = await getAllSessions();
        const online = sessions.filter(session =>
            ['connected', 'connecting', 'reconnecting'].includes(session.status)
        ).length;
        return res.json({ online, total: sessions.length });
    });

    app.get('/api/paired-list', async (req, res) => {
        return res.json({ numbers: await getAllSessions() });
    });

    app.post('/api/owner/verify', (req, res) => {
        if (!OWNER_CODE) {
            return res.status(503).json({ error: 'owner_code_not_configured' });
        }
        const supplied = String(req.body?.code || '');
        const expected = Buffer.from(OWNER_CODE);
        const actual = Buffer.from(supplied);
        if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
            return res.status(401).json({ error: 'invalid_code' });
        }
        return res.json({ token: issueOwnerToken() });
    });

    app.get('/api/owner/sessions', requireOwner, async (req, res) => {
        return res.json({ numbers: await getAllSessions() });
    });

    app.post('/api/owner/disconnect', requireOwner, async (req, res) => {
        const number = cleanNumber(req.body?.number);
        if (!number) return res.status(400).json({ success: false, error: 'invalid_number' });

        const results = await Promise.allSettled(WORKER_SERVERS.map(base =>
            requestJson(`${base}/api/disconnect`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ numero: number })
            }, 8000)
        ));
        const success = results.some(result =>
            result.status === 'fulfilled' &&
            result.value.response.ok &&
            (result.value.data.success === true || result.value.data.ok === true)
        );
        if (!success) return res.status(502).json({ success: false, error: 'disconnect_failed' });
        return res.json({ success: true });
    });
};
