import mongoose from 'mongoose';

/**
 * A file of a deleted account that still has to be removed from storage. It is
 * written down before the account's rows are deleted, because afterwards nothing
 * knows the link any more, and it is gone when the file is
 * (services/accountDeletion.service.js). It does not say whose file it was.
 *
 * Also, for a moment, every version for older phones that is being stored: if that
 * is interrupted while its picture is deleted, the version must not be left behind
 * (storeCompatPicture in utils/bunny.js).
 */
const FileRemovalSchema = new mongoose.Schema({
    url: { type: String, required: true },
    nextAttemptAt: { type: Date, required: true, index: true },
    // How often somebody else still used the file when we wanted to remove it.
    timesInUse: { type: Number, default: 0 },
    failures: { type: Number, default: 0 },
    lastError: { type: String, default: '' },
}, { timestamps: true });

export default mongoose.model('FileRemoval', FileRemovalSchema);
