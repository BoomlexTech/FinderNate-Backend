import { User } from '../models/user.models.js';
import { getPushTargets, sendFcmToTargets } from './pushTargets.service.js';

/**
 * Calls on an iPhone. Android draws its own ringing banner from the data of the
 * push and takes it down itself (see `androidDataOnly` in
 * pushTargets.service.js). On an iPhone that is not open, no code of ours runs:
 * iOS draws the banner and plays the ring, and only another push can change it.
 * So the server has to say everything there:
 *
 *  - ringOnIphone: a loud banner with the caller's name. It is not delivered
 *    any more once the call can no longer be answered.
 *  - replaceRingOnIphones: one quiet line in its place when the call is over or
 *    was answered. Both carry the call's id as `apns-collapse-id`, and iOS shows
 *    only the last message with the same id: one call, one banner.
 */

/** The ringtone inside the iPhone app (ios/Runner/findernate_ring.caf). */
const RING_SOUND = 'findernate_ring.caf';
const RING_LASTS_SECONDS = 45;

const headersFor = (callId, expiresInSeconds) => ({
    'apns-push-type': 'alert',
    'apns-priority': '10',
    'apns-collapse-id': String(callId),
    ...(expiresInSeconds ? { 'apns-expiration': String(Math.floor(Date.now() / 1000) + expiresInSeconds) } : {}),
});

/** The `iphone` part of the push for an incoming call. */
export const ringOnIphone = ({ callId, callerName, callType }) => ({
    title: callerName,
    body: `Incoming ${callType} call`,
    headers: headersFor(callId, RING_LASTS_SECONDS),
    aps: { sound: RING_SOUND },
});

const idOf = (person) => String(person?._id ?? person);

/**
 * Puts one quiet line in the place of the ringing banner, on the iPhones of
 * whoever was called.
 *
 * `outcome` is 'missed', 'declined' or 'answered'. We cannot tell which phone
 * answered, and to the app "call_ended" means "hang up", which would end the
 * call on the phone that did. So "answered" is sent as a line about the chat
 * ('message'): the app says nothing about it while it is open, and a tap opens
 * the chat with the caller.
 */
export const replaceRingOnIphones = async (call, outcome) => {
    const callerId = idOf(call.initiator);
    const called = call.participants.map(idOf).filter((id) => id !== callerId);
    const iphones = (await getPushTargets(called)).filter((t) => t.isIphone);
    if (!iphones.length) return;

    const caller = await User.findById(callerId).select('username fullName profileImageUrl').lean();
    const callId = idOf(call);
    const callerName = caller?.fullName || caller?.username || 'Someone';
    const answered = outcome === 'answered';
    const title = callerName;
    const body = answered ? 'Call answered' : outcome === 'declined' ? 'Call declined' : `Missed ${call.callType} call`;

    await sendFcmToTargets(iphones, {
        title,
        body,
        type: answered ? 'message' : 'call_ended',
        data: answered
            ? { chatId: call.chatId, senderId: callerId, senderName: callerName, senderAvatar: caller?.profileImageUrl || '' }
            : { callId, callerName, reason: outcome, shouldDismiss: 'true' },
        iphone: { title, body, headers: headersFor(callId), aps: { 'interruption-level': 'passive' } },
    });
};
