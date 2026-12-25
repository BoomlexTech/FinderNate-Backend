import cron from 'node-cron';
import Report from '../models/report.models.js';
import { redisClient } from '../config/redis.config.js';
import { sendAdminAlert } from '../utils/adminAlert.utils.js';

/**
 * E-mails the admin that there are new reports to look at. The apps promise an
 * answer within 24 hours, and nobody sits in front of the admin panel all day.
 *
 * Looks every 10 minutes and sends at most one e-mail an hour, however many
 * reports come in. It holds numbers only: no names and nothing of what was
 * reported. The key in Redis is the hour; it also keeps a second server from
 * sending the same e-mail.
 */
const HOUR_KEY = 'fn:report-mail';
const ONE_HOUR = 60 * 60;
const OPEN = { status: { $in: ['pending', 'under_review'] } };

export const mailNewReports = async ({ send = sendAdminAlert } = {}) => {
    const fresh = await Report.find({ ...OPEN, mailedAt: null }).select('reason').limit(5000).lean();
    if (!fresh.length) return { sent: false };
    if ((await redisClient.set(HOUR_KEY, '1', 'EX', ONE_HOUR, 'NX')) !== 'OK') return { sent: false };

    const reports = `${fresh.length} new report${fresh.length === 1 ? '' : 's'}`;
    const childSafety = fresh.filter((report) => report.reason === 'childSafety').length;
    const result = await send({
        subject: childSafety ? `Child safety: please check ${reports} now` : `${reports} to check`,
        title: `${reports} to check`,
        preheader: childSafety ? `${childSafety} about child safety.` : '',
        intro: 'People reported posts, comments or accounts on Findernate. The app promises them that somebody looks at it within 24 hours.',
        details: [
            ['New', String(fresh.length)],
            ['About child safety', String(childSafety)],
            ['Open in total', String(await Report.countDocuments(OPEN))],
        ],
        footer: 'Open the admin panel and choose Reports. The next e-mail comes in an hour at the earliest.',
    });
    // Not marked, so the next e-mail in an hour is about these as well.
    if (!result?.success) {
        console.warn(`[reports] could not e-mail the admin about ${reports}: ${result?.error}`);
        return { sent: false };
    }
    await Report.updateMany({ _id: { $in: fresh.map((report) => report._id) } }, { $set: { mailedAt: new Date() } }, { timestamps: false });
    return { sent: true, reports: fresh.length };
};

export const startReportMailJob = () => {
    // This index allowed one report about an account per person, whatever it was
    // about. The one that replaced it includes the thing (report.models.js).
    Report.collection.dropIndex('reporterId_1_reportedUserId_1').catch((err) => {
        if (err?.codeName !== 'IndexNotFound' && err?.codeName !== 'NamespaceNotFound') {
            console.warn('[reports] the old index is still there:', err?.message);
        }
    });
    cron.schedule('*/10 * * * *', () => { mailNewReports().catch((err) => console.error('[reports] mail run failed:', err?.message)); });
};
