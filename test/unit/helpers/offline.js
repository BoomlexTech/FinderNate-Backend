/**
 * Keeps a unit test off the network. Many controllers open Redis connections as
 * soon as they are imported; with nothing listening those would keep trying for
 * ever, and the test file would never finish. Closed connections fail at once,
 * which the code under test already treats as "no cache".
 *
 * Call it before the first test of every file that imports such a controller.
 */
export const closeRedis = async () => {
    const { redisClient, redisPubSub, redisPublisher } = await import('../../../src/config/redis.config.js');
    for (const client of [redisClient, redisPubSub, redisPublisher]) {
        client.removeAllListeners('close');
        client.removeAllListeners('error');
        client.on('error', () => {});
        client.disconnect();
    }
};
