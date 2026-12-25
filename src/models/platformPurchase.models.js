import mongoose from 'mongoose';

/**
 * Payments to Findernate itself (Phase 4): ads (#27), the re-KYC fee (#74),
 * one-time listings (#80) and the plan for regular users (#77). One row per
 * attempt; `status` turns `paid` only after the gateway, Google Play or the App
 * Store has confirmed it, and fulfilment runs once (`fulfilledAt`).
 *
 * `paid` means the money has arrived. It does NOT mean that the buyer got
 * anything for it: that is `fulfilledAt`, which is written after the item was
 * given and never before.
 *
 * An App Store row records what Apple charged, in the buyer's own currency:
 * `total` is Apple's price, which already includes tax. Apple does not say how
 * much of it is tax, so `amount` is the same figure and `gst` is 0.
 */
const platformPurchaseSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind: { type: String, enum: ['ad', 're_kyc', 'listing', 'plus'], required: true },
    refId: { type: mongoose.Schema.Types.ObjectId, default: null },
    description: String,
    amount: { type: Number, required: true },   // before GST
    gstPercent: { type: Number, default: 18 },
    gst: { type: Number, default: 0 },
    total: { type: Number, required: true },    // what was charged
    currency: { type: String, default: 'INR' },
    provider: { type: String, enum: ['cashfree', 'google_play', 'app_store', 'free'], required: true },
    cashfreeOrderId: { type: String, index: true, sparse: true },
    cashfreePaymentId: String,
    playProductId: String,
    playPurchaseToken: { type: String, index: true, sparse: true },
    playOrderId: String,
    appleTransactionId: String,
    appleProductId: String,
    // 'Sandbox' is TestFlight and App Review: nobody paid, so leave it out of revenue.
    appleEnvironment: { type: String, enum: ['Production', 'Sandbox', 'Xcode', 'LocalTesting'] },
    status: { type: String, enum: ['created', 'paid', 'failed', 'refunded'], default: 'created', index: true },
    paidAt: Date,
    // When the item had been given. The only thing an answer of "paid" may rest on.
    fulfilledAt: Date,
    // Somebody is giving the item, or taking it back, right now (withPurchase in
    // platformPayments.controllers.js). It proves nothing: one that a stopped
    // server left behind runs out, and the next attempt finishes the work.
    claimedAt: Date,
    invoiceNumber: String,
    // A refund by Apple: when, and how much unused time it takes back
    // (milliseconds), so that a refund Apple reverses can give back exactly that.
    // Written BEFORE the item is taken; `status` turns `refunded` afterwards.
    refundedAt: Date,
    takenBackMs: Number,
    // The ad or listing of a payment that was refunded before it had given
    // anything. `refId` is emptied then, so that the ad can be paid for again.
    releasedRefId: { type: mongoose.Schema.Types.ObjectId },
}, { timestamps: true });

platformPurchaseSchema.index({ kind: 1, refId: 1 });

// One App Store transaction pays once. The same transaction can arrive twice in
// the same moment (the app posting it again while the first answer is on its
// way), and looking first and writing afterwards would let both through.
platformPurchaseSchema.index(
    { appleTransactionId: 1 },
    { unique: true, partialFilterExpression: { appleTransactionId: { $type: 'string' } } }
);
// And one ad or listing is paid by one transaction. Two payments confirmed at the
// same moment without saying what they are for would otherwise both be matched to
// the oldest unpaid ad, and one of them would buy nothing. (A payment that is
// refunded before it gave anything lets go of its ad, see `releasedRefId`.)
platformPurchaseSchema.index(
    { refId: 1 },
    { unique: true, name: 'one_app_store_payment_per_item', partialFilterExpression: { provider: 'app_store', refId: { $type: 'objectId' } } }
);

const PlatformPurchase = mongoose.model('PlatformPurchase', platformPurchaseSchema);

// The indexes are built after the server has started, and Mongoose says nothing when
// one cannot be. "Pays once" rests on the two above, so that has to be in the log. Only
// the code: the message can repeat Apple's id of a payment.
PlatformPurchase.on('index', (error) => {
    if (error) console.error(`❌ [platform-pay] An index of platformpurchases could not be built (${error.codeName || error.code || error.name}). Do not switch IOS_PURCHASES_ENABLED on before it is there.`);
});

export default PlatformPurchase;
