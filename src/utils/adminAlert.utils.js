import { sendEmail } from './sendEmail.js';
import { renderEmail, emailParagraph, emailDetails, emailCallout } from './emailTemplate.js';

/**
 * Email the owner when a human has to act, without making the request that
 * triggered it wait or fail.
 *
 * Goes to ADMIN_ALERT_EMAIL, falling back to SUPPORT_EMAIL (the same pair the
 * guest-refund alert uses). Never throws: with no address set it just reports
 * `success: false`, and sendEmail already returns a result instead of throwing.
 * Callers do not await it on a user-facing path.
 *
 * @param {object} alert
 * @param {string} alert.subject
 * @param {string} alert.title
 * @param {string} [alert.preheader]
 * @param {string} alert.intro
 * @param {string} [alert.quote]  Text shown in a callout, e.g. the user's message
 * @param {Array<[string, string]>} [alert.details]
 * @param {string} [alert.footer]
 */
export const sendAdminAlert = async ({ subject, title, preheader = '', intro, quote, details = [], footer }) => {
    const to = process.env.ADMIN_ALERT_EMAIL || process.env.SUPPORT_EMAIL;
    if (!to) return { success: false, error: 'ADMIN_ALERT_EMAIL and SUPPORT_EMAIL are both unset' };

    try {
        const rows = details.map(([label, value]) => [label, String(value || 'Not provided')]);

        const bodyHtml =
            emailParagraph(intro, { topGap: 0 })
            + (quote ? emailCallout(quote) : '')
            + (rows.length ? emailDetails(rows) : '')
            + (footer ? emailParagraph(footer) : '');

        const textBody = [
            title, '',
            intro, '',
            ...(quote ? [quote, ''] : []),
            ...rows.map(([label, value]) => `${label}: ${value}`),
            ...(rows.length ? [''] : []),
            ...(footer ? [footer] : [])
        ].join('\n');

        return await sendEmail({
            to,
            subject: String(subject).replace(/[\r\n]+/g, ' '),
            html: renderEmail({ title, preheader, bodyHtml }),
            text: textBody
        });
    } catch (err) {
        console.error('[admin-alert] Could not send alert:', err?.message);
        return { success: false, error: err?.message || 'Alert failed' };
    }
};

/**
 * The same alert, sent at most once in [days] days for a given [key].
 *
 * For something that is seen again and again until a human deals with it: the
 * iPhone app hands an unresolved purchase back at every start, and one email per
 * start would teach the owner to ignore them. The claim lives in Redis so that a
 * restart or a second server does not start over. If Redis cannot be asked the
 * alert goes out anyway (a repeat is better than silence), and if the email could
 * not be sent the claim is given back so the next occasion can try again.
 *
 * Never throws. Callers do not await it on a user-facing path.
 */
export const sendAdminAlertOnce = async (key, alert, { days = 7 } = {}) => {
    const claimKey = `admin-alert:${key}`;
    let redis = null;
    let claimed = false;
    try {
        ({ redisClient: redis } = await import('../config/redis.config.js'));
        claimed = (await redis.set(claimKey, '1', 'EX', days * 24 * 60 * 60, 'NX')) === 'OK';
        if (!claimed) return { success: true, alreadySent: true };
    } catch (err) {
        console.warn('[admin-alert] Could not check for an earlier alert:', err?.message);
    }

    const result = await sendAdminAlert(alert);
    if (claimed && !result?.success) {
        try {
            await redis.del(claimKey);
        } catch { /* it expires on its own */ }
    }
    return result;
};
