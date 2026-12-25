import cron from 'node-cron';
import { removeDueFiles } from '../services/accountDeletion.service.js';

/**
 * Removes the files of deleted accounts from storage, every 5 minutes as far as
 * there are any. The rules are in services/accountDeletion.service.js.
 */
let running = false;

const runOnce = async () => {
    if (running) return;
    running = true;
    try {
        const { removed, stillUsed, failed } = await removeDueFiles();
        if (removed || stillUsed || failed) {
            console.log(`[file-removal] ${removed} file(s) of deleted accounts removed, ${stillUsed} still used by others, ${failed} failed`);
        }
    } catch (err) {
        console.error('[file-removal] run failed:', err?.message || err);
    } finally {
        running = false;
    }
};

export const startFileRemovalJob = () => {
    cron.schedule('*/5 * * * *', runOnce);
};
