import mongoose from 'mongoose';

const SocialMediaSchema = new mongoose.Schema({
    platform: String,
    url: String
}, { _id: false });

const ContactSchema = new mongoose.Schema({
    phone: String,
    email: { type: String, lowercase: true },
    website: String,
    socialMedia: [SocialMediaSchema]
}, { _id: false });

// Document Schema for business verification documents
const DocumentSchema = new mongoose.Schema({
    documentType: {
        type: String,
        required: true,
        enum: ['gst', 'aadhaar', 'pan', 'license', 'registration', 'other']
    },
    documentName: { type: String, required: true },
    documentUrl: { type: String, required: true },
    uploadedAt: { type: Date, default: Date.now },
    verified: { type: Boolean, default: false },
    verifiedAt: { type: Date },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    remarks: { type: String }
}, { _id: true });

// 🌐 GeoJSON Point Schema for business location
const GeoJSONPointSchema = new mongoose.Schema({
    type: {
        type: String,
        enum: ['Point'],
        default: 'Point'
    },
    coordinates: {
        type: [Number], // [longitude, latitude]
        index: '2dsphere'
    }
}, { _id: false });

const LocationSchema = new mongoose.Schema({
    address: String,
    city: String,
    state: String,
    country: String,
    postalCode: String,
    coordinates: GeoJSONPointSchema, // Add coordinates for live location
    isLiveLocationEnabled: { type: Boolean, default: false }, // Toggle for live location feature
    lastLocationUpdate: { type: Date } // Track when location was last updated
}, { _id: false });

const BusinessSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        unique: true, // Ensure one business profile per user
        index: true
    },
    businessName: { type: String, trim: true, index: true },
    businessType: { type: String, index: true },
    description: { type: String },
    category: { type: String, index: true },
    subcategory: { type: String, index: true },
    contact: ContactSchema,
    location: LocationSchema,
    rating: { type: Number },
    tags: { type: [String], index: true },
    website: { type: String },
    gstNumber: { type: String, required: false },
    aadhaarNumber: { type: String, required: false },

    // Array of verification documents
    documents: [DocumentSchema],

    // Bank details for payment settlement
    bankDetails: {
        accountHolderName: { type: String, trim: true },
        bankName: { type: String, trim: true },
        accountNumber: { type: String },
        ifscCode: { type: String, uppercase: true },
        accountType: {
            type: String,
            enum: ['savings', 'current'],
            lowercase: true
        },
        upiId: { type: String, lowercase: true },
        branchName: { type: String, trim: true },
        paymentQRCode: { type: String }, // URL to QR code image for manual payments
        isVerified: { type: Boolean, default: false },
        verifiedAt: { type: Date },
        verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
        updatedAt: { type: Date }
    },

    logoUrl: { type: String },
    isVerified: { type: Boolean, default: false },
    followers: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
    insights: {
        views: { type: Number, default: 0 },
        clicks: { type: Number, default: 0 },
        conversions: { type: Number, default: 0 }
    },
    // plan1 = Free, basic = Basic, plan2 = Pro, plan3 = Premium, plan4 = the
    // unsold legacy top tier. Anything but plan1 is a paid plan.
    plan: {
        type: String,
        enum: ['plan1', 'basic', 'plan2', 'plan3', 'plan4'],
        default: 'plan1'
    },
    subscriptionStatus: {
        type: String,
        enum: ['active', 'inactive', 'pending'],
        default: 'pending'
    },
    // Admin verification fields
    verificationStatus: {
        type: String,
        enum: ['pending', 'approved', 'rejected'],
        default: 'pending'
    },
    verificationRemarks: { type: String },
    verifiedAt: { type: Date },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    rejectedAt: { type: Date },
    rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },

    // Document-specific verification fields
    gstVerified: { type: Boolean, default: false },
    gstVerifiedAt: { type: Date },
    gstVerifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },

    aadhaarVerified: { type: Boolean, default: false },
    aadhaarVerifiedAt: { type: Date },
    aadhaarVerifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },

    // Post type controls for business profile
    postSettings: {
        allowProductPosts: { type: Boolean, default: true },
        allowServicePosts: { type: Boolean, default: true }
    },

    // The named contact a Corporate subscriber is promised. Contact details are
    // copied in rather than referenced, so the manager need not be an Admin user;
    // adminId is only set when they are.
    accountManager: {
        adminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
        name: { type: String, trim: true },
        email: { type: String, trim: true, lowercase: true },
        phone: { type: String, trim: true },
        hours: { type: String, trim: true },
        assignedAt: { type: Date },
        assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' }
    },

    // Flag to track if business profile is fully created (one-time creation)
    isProfileCompleted: { type: Boolean, default: false },
    // Phase 2 #20: show contact.socialMedia links on the public business
    // profile. On by default; the owner can hide them from Business Settings.
    showSocialLinks: { type: Boolean, default: true },

    // ── Phase 4: business trust ─────────────────────────────────────────────
    // #79 Registered (GSTIN + business PAN) or unregistered (Aadhaar + PAN).
    registrationType: { type: String, enum: ['registered', 'unregistered', null], default: null },
    panNumber: { type: String, uppercase: true, trim: true },
    // #30, #74 Automatic KYC. `status` drives who sees the business's posts
    // (utils/phase4.rules.js visibilityTier). Only results and masked numbers
    // are kept; full Aadhaar numbers are never stored.
    kyc: {
        status: { type: String, enum: ['not_started', 'pending', 'needs_review', 'verified', 'rejected', 'recheck_required'], default: undefined },
        source: { type: String, enum: ['auto', 'admin', 'legacy_admin'], default: undefined },
        checks: {
            gst: { valid: Boolean, active: Boolean, legalName: String, tradeName: String, pan: String, checkedAt: Date, refId: String },
            pan: { valid: Boolean, name: String, pan: String, checkedAt: Date, refId: String },
            aadhaar: { valid: Boolean, name: String, last4: String, checkedAt: Date, refId: String }
        },
        reasons: [String],
        submittedAt: Date,
        verifiedAt: Date,
        reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
        // Q10: businesses approved before Phase 4 must complete the automatic
        // check by this date once it's available, or their posts are hidden.
        recheckDueAt: Date,
        // #74 re-KYC: paid to unlock confirmed details for changes, and by which
        // PlatformPurchase, so that one payment unlocks them once.
        reKycPaidAt: Date,
        reKycPurchaseId: { type: mongoose.Schema.Types.ObjectId }
    },
    // #4 Email confirmation of the business details, then locked.
    detailsConfirmation: {
        status: { type: String, enum: ['none', 'sent', 'confirmed', 'rejected'], default: 'none' },
        sentAt: Date,
        respondedAt: Date,
        snapshot: mongoose.Schema.Types.Mixed
    },
    detailsLocked: { type: Boolean, default: false },
    // Stored copy of the computed visibility tier, for search and the admin panel.
    visibilityTier: { type: String, enum: ['hidden', 'network', 'public', 'premium'], default: undefined, index: true }
}, { timestamps: true });

BusinessSchema.index({ 'kyc.status': 1, updatedAt: -1 });

// 🚀 Auto-verify business when subscription becomes active
BusinessSchema.pre('save', async function (next) {
    // Check if subscriptionStatus is being modified and set to 'active'
    if (this.isModified('subscriptionStatus') && this.subscriptionStatus === 'active') {
        // Automatically verify the business
        this.isVerified = true;

    }
    next();
});

export default mongoose.model('Business', BusinessSchema);
