// Both editors and the Node server use the same binary limits.
(function () {
    const MiB = 1024 * 1024;
    const policy = Object.freeze({
        MAX_MEDIA_BYTES: 5 * 1024 * MiB,
        SINGLE_SHOT_MAX: 90 * MiB,
        CHUNK_SIZE: 5 * MiB,
        MAX_CHUNK_BYTES: 10 * MiB,
        RESUME_TTL: 24 * 60 * 60 * 1000
    });
    if (typeof module !== 'undefined' && module.exports) module.exports = policy;
    else globalThis.MyaUploadPolicy = policy;
})();
