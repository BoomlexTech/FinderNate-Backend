import express from "express";
import { upload } from "../middlewares/multerConfig.js";
import { verifyJWT } from "../middlewares/auth.middleware.js";
import { compatPictureRateLimit } from "../middlewares/rateLimiter.middleware.js";
import {
    uploadSingleMedia,
    uploadMultipleMedia,
    deleteMedia,
    deleteMultipleMedia,
    getMediaInfo,
    getCompatPicture,
} from "../controllers/uploadMedia.controllers.js";

const router = express.Router();

// A picture for phones that cannot show AVIF. Public: guests see the feed too.
router.get("/compat", compatPictureRateLimit, getCompatPicture);

router.use(verifyJWT);

// Upload single file — image / video / audio / document
// Limits: image 10 MB · video 50 MB · audio 6 MB · file 7 MB
router.post("/upload-single", upload.single("media"), uploadSingleMedia);

// Upload multiple files
router.post("/upload-multiple", upload.array("media", 10), uploadMultipleMedia);

// Delete single file
router.delete("/delete", deleteMedia);

// Delete multiple files
router.delete("/delete-multiple", deleteMultipleMedia);

// Get file info
router.get("/info", getMediaInfo);

export default router; 