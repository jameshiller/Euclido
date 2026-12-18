const fs = require("node:fs");
const path = require("node:path");

const Logger = require("../../Logger");

const LOGS_BASE_PATH = "/userdata/logs";
const RUN_INTERVAL_MS = 5 * 60 * 1000;
const HIGH_WATERMARK_PERCENT = 70;
const LOW_WATERMARK_PERCENT = 50;
const KEEP_RECENT_MS = 2 * 60 * 1000;

// Subdirectories of the log tree to clean. crash/, version/ and ota/ are deliberately not scanned
const SCAN_SUBDIRECTORIES = [
    {name: "app", recursive: true},
    {name: "iot", recursive: false}
];

// Names of rotated logs. Anything else (current *.log, .ppm, .pgm, .map, .txt, ...) stays untouched
const ROTATED_LOG_NAME_PATTERNS = [
    /\.log\.gz$/,
    /\.log-\d+\.gz$/,
    /^ulog_mcu\.ulg-\d+\.gz$/,
    /\.\d{8}-\d{6}\.log$/
];

// Kept even though no pattern matches it, spelled out to be safe
const NEVER_DELETE_NAMES = ["ulog_mcu.ulg"];

/**
 * Keeps the vendor's log tmpfs on Midea robots from filling up.
 *
 * /userdata/logs is a small tmpfs that the vendor processes write and rotate their logs into. With the
 * cloud disabled nothing uploads and removes the rotated files, so the tmpfs fills up within about a day,
 * the vendor logger stops writing and rotation leaves 0-byte files behind.
 *
 * This job checks the filesystem usage every few minutes. At or above the high watermark it deletes the
 * oldest rotated log files (by mtime) until usage is at or below the low watermark or nothing is left.
 * Only files matching the rotated log names under app/ and iot/ are candidates; current logs, .INFO
 * symlink targets, freshly written files, crash dumps and anything outside the log tree are never touched.
 * Errors are logged as warnings; housekeeping must never crash Euclido.
 */
class MideaLogHousekeeping {
    /**
     * @param {object} [options]
     * @param {string} [options.basePath] the log tree to clean, overridable for tests
     * @param {() => Promise<number>} [options.getUsage] returns current filesystem usage in percent, overridable for tests
     */
    constructor(options = {}) {
        this.basePath = options.basePath ?? LOGS_BASE_PATH;
        this.getUsage = options.getUsage ?? (async () => {
            const stats = await fs.promises.statfs(this.basePath);

            if (stats.blocks <= BigInt(0)) {
                return 0;
            }

            return Number(stats.blocks - stats.bavail) / Number(stats.blocks) * 100;
        });

        this.interval = undefined;
    }

    start() {
        if (this.interval !== undefined) {
            return;
        }

        if (!fs.existsSync(this.basePath)) {
            Logger.debug(`Log housekeeping: ${this.basePath} does not exist, not starting`);

            return;
        }

        this.interval = setInterval(() => {
            this.runOnce();
        }, RUN_INTERVAL_MS);
        this.interval.unref();

        this.runOnce();
    }

    stop() {
        if (this.interval !== undefined) {
            clearInterval(this.interval);
            this.interval = undefined;
        }
    }

    /**
     * One housekeeping run. Never throws.
     */
    runOnce() {
        return this.runOnceInner().catch(e => {
            Logger.warn("Log housekeeping failed", e);
        });
    }

    /**
     * @private
     */
    async runOnceInner() {
        const usageBefore = await this.getUsage();
        if (usageBefore < HIGH_WATERMARK_PERCENT) {
            return;
        }

        const candidates = await this.findCandidates();
        let deletedCount = 0;
        let freedBytes = 0;

        for (const candidate of candidates) {
            try {
                await fs.promises.unlink(candidate.path);
            } catch (e) {
                Logger.warn(`Log housekeeping: could not delete ${candidate.path}`, e);

                continue;
            }

            deletedCount++;
            freedBytes += candidate.size;

            if (await this.getUsage() <= LOW_WATERMARK_PERCENT) {
                break;
            }
        }

        if (deletedCount > 0) {
            const usageAfter = await this.getUsage();

            Logger.info(`Log housekeeping: deleted ${deletedCount} rotated log files (${freedBytes} bytes freed), filesystem usage ${usageBefore.toFixed(1)}% -> ${usageAfter.toFixed(1)}%`);
        }
    }

    /**
     * Rotated log files that may be deleted, oldest first.
     *
     * @returns {Promise<Array<{path: string, mtimeMs: number, size: number}>>}
     */
    async findCandidates() {
        const infoSymlinks = [];
        const files = [];

        for (const scanDirectory of SCAN_SUBDIRECTORIES) {
            await this.collectEntries(
                path.join(this.basePath, scanDirectory.name),
                scanDirectory.recursive,
                infoSymlinks,
                files
            );
        }

        const protectedPaths = this.collectProtectedPaths(infoSymlinks);
        const newestAllowedMtime = Date.now() - KEEP_RECENT_MS;

        return files
            .filter(file => ROTATED_LOG_NAME_PATTERNS.some(pattern => pattern.test(file.name)))
            .filter(file => !NEVER_DELETE_NAMES.includes(file.name))
            .filter(file => !protectedPaths.has(file.path))
            .filter(file => file.mtimeMs <= newestAllowedMtime)
            .sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.path.localeCompare(b.path));
    }

    /**
     * Walks a directory, collecting regular files and *.INFO symlinks. Symlinked directories are not
     * followed, so the walk (and with it every deletion) stays inside the log tree.
     *
     * @private
     * @param {string} directory
     * @param {boolean} recursive
     * @param {Array<string>} infoSymlinks collects paths of *.INFO symlinks
     * @param {Array<{path: string, name: string, mtimeMs: number, size: number}>} files collects regular files
     */
    async collectEntries(directory, recursive, infoSymlinks, files) {
        /** @type {import("node:fs").Dirent[]} */
        let entries;
        try {
            entries = await fs.promises.readdir(directory, {withFileTypes: true});
        } catch (e) {
            Logger.warn(`Log housekeeping: could not read ${directory}`, e);

            return;
        }

        for (const entry of entries) {
            const entryPath = path.join(directory, entry.name);

            if (entry.isSymbolicLink()) {
                if (entry.name.endsWith(".INFO")) {
                    infoSymlinks.push(entryPath);
                }
            } else if (entry.isDirectory()) {
                if (recursive) {
                    await this.collectEntries(entryPath, recursive, infoSymlinks, files);
                }
            } else if (entry.isFile()) {
                try {
                    const stats = await fs.promises.stat(entryPath);

                    files.push({
                        path: entryPath,
                        name: entry.name,
                        mtimeMs: stats.mtimeMs,
                        size: stats.size
                    });
                } catch (e) {
                    Logger.warn(`Log housekeeping: could not stat ${entryPath}`, e);
                }
            }
        }
    }

    /**
     * The *.INFO symlinks themselves and, as long as they stay inside the log tree, the files they point to.
     *
     * @private
     * @param {Array<string>} infoSymlinks
     * @returns {Set<string>}
     */
    collectProtectedPaths(infoSymlinks) {
        const protectedPaths = new Set(infoSymlinks);

        for (const infoSymlink of infoSymlinks) {
            try {
                const target = path.resolve(path.dirname(infoSymlink), fs.readlinkSync(infoSymlink));

                if (target.startsWith(this.basePath + path.sep)) {
                    protectedPaths.add(target);
                }
            } catch (e) {
                Logger.warn(`Log housekeeping: could not read symlink target of ${infoSymlink}`, e);
            }
        }

        return protectedPaths;
    }
}

module.exports = MideaLogHousekeeping;
