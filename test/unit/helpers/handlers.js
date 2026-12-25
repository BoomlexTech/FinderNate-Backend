import net from 'node:net';
import nodemailer from 'nodemailer';

/**
 * Runs one request handler the way Express would, without a server. Resolves to
 * { status, body, headers } or to { error } when the handler passed one on.
 */
export const run = (handler, req = {}) => new Promise((resolve) => {
    const headers = {};
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { resolve({ status: this.statusCode, body: JSON.parse(JSON.stringify(body)), headers }); return this; },
        end() { resolve({ status: this.statusCode, body: null, headers }); return this; },
        setHeader(name, value) { headers[name] = value; },
        cookie() { return this; },
        clearCookie() { return this; },
    };
    const request = { body: {}, params: {}, query: {}, headers: {}, get: () => undefined, ip: '127.0.0.1', ...req };
    handler(request, res, (error) => resolve(error ? { error, status: error.statusCode, body: null } : { next: true }));
});

/**
 * Keeps a test on this computer. Call it before the first test of every file
 * that imports a controller.
 *
 * Many of them open their Redis connections as soon as they are imported. With
 * nothing listening those would keep trying for ever and the test file would
 * never finish. Closed, every call fails at once, which the code already treats
 * as "no cache". And whatever a handler does after its answer (an email, a push,
 * a look at a map) must not reach anybody.
 */
export const offline = async () => {
    nodemailer.createTransport = () => ({ sendMail: async () => { throw new Error('no email from tests'); } });
    net.Socket.prototype.connect = function connect() {
        process.nextTick(() => this.destroy(new Error('no network in tests')));
        return this;
    };

    const { redisClient, redisPubSub, redisPublisher } = await import('../../../src/config/redis.config.js');
    const { likeQueue } = await import('../../../src/queues/likeQueue.js');
    likeQueue.on('error', () => {});
    likeQueue.close().catch(() => {});
    for (const client of [redisClient, redisPubSub, redisPublisher, likeQueue.connection._client]) {
        client.removeAllListeners('close');
        client.removeAllListeners('error');
        client.on('error', () => {});
        client.disconnect();
    }
};
