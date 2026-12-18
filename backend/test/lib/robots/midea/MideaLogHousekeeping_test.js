const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { afterEach, describe, it } = require("node:test");

const MideaLogHousekeeping = require("../../../../lib/robots/midea/MideaLogHousekeeping");

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Usage function returning the given percentages in order, repeating the last one when they run out.
 *
 * @param {Array<number>} values
 * @returns {() => Promise<number>}
 */
function scriptedUsage(values) {
    let index = 0;

    return async () => {
        const value = values[Math.min(index, values.length - 1)];
        index++;

        return value;
    };
}

describe("MideaLogHousekeeping", () => {
    const tempPaths = [];

    afterEach(() => {
        while (tempPaths.length > 0) {
            fs.rmSync(tempPaths.pop(), {recursive: true, force: true, maxRetries: 5});
        }
    });

    /**
     * @param {string} [prefix]
     * @returns {string}
     */
    function makeTempDir(prefix) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix ?? "midea-log-housekeeping-"));
        tempPaths.push(dir);

        return dir;
    }

    /**
     * @param {string} base
     * @param {string} relativePath
     * @param {number} ageMs how old the mtime should be
     * @param {string} [content]
     * @returns {string} the file's full path
     */
    function makeFile(base, relativePath, ageMs, content) {
        const fullPath = path.join(base, relativePath);
        fs.mkdirSync(path.dirname(fullPath), {recursive: true});
        fs.writeFileSync(fullPath, content ?? "log data");

        const ageSeconds = Math.floor((Date.now() - ageMs) / 1000);
        fs.utimesSync(fullPath, ageSeconds, ageSeconds);

        return fullPath;
    }

    it("finds rotated log candidates oldest first", async () => {
        const base = makeTempDir();
        makeFile(base, "app/planner/oldest.log.gz", 30 * DAY_MS);
        makeFile(base, "app/rot/mid.log-3.gz", 25 * DAY_MS);
        makeFile(base, "app/planner/newer.log.gz", 20 * DAY_MS);
        makeFile(base, "iot/ulog_mcu.ulg-1.gz", 12 * DAY_MS);
        makeFile(base, "app/slam/app.slam.20261201-120000.log", 11 * DAY_MS);
        makeFile(base, "app/slam/current.log", 11 * DAY_MS);
        fs.symlinkSync("current.log", path.join(base, "app/slam", "app.slam.INFO"));

        const housekeeping = new MideaLogHousekeeping({basePath: base});
        const candidates = await housekeeping.findCandidates();

        assert.deepStrictEqual(candidates.map(candidate => candidate.path), [
            path.join(base, "app/planner/oldest.log.gz"),
            path.join(base, "app/rot/mid.log-3.gz"),
            path.join(base, "app/planner/newer.log.gz"),
            path.join(base, "iot/ulog_mcu.ulg-1.gz"),
            path.join(base, "app/slam/app.slam.20261201-120000.log")
        ]);

        assert.ok(candidates.every(candidate => typeof candidate.size === "number" && candidate.size > 0));
        assert.ok(candidates.every(candidate => candidate.mtimeMs <= Date.now() - DAY_MS));
    });

    it("excludes current logs, fresh files, non-logs and protected directories", async () => {
        const base = makeTempDir();
        makeFile(base, "app/planner/fresh.log.gz", 60 * 1000);
        makeFile(base, "app/planner/ulog_mcu.ulg", 5 * DAY_MS);
        makeFile(base, "app/planner/image.ppm", 5 * DAY_MS);
        makeFile(base, "app/planner/image.pgm", 5 * DAY_MS);
        makeFile(base, "app/planner/room.map", 5 * DAY_MS);
        makeFile(base, "app/planner/notes.txt", 5 * DAY_MS);
        makeFile(base, "app/planner/plain.log", 5 * DAY_MS);
        makeFile(base, "app/planner/not-a-rotation.log.tar.gz", 5 * DAY_MS);
        const infoTarget = makeFile(base, "app/planner/app.planner.20261212-080000.log", 5 * DAY_MS);
        fs.symlinkSync("app.planner.20261212-080000.log", path.join(base, "app/planner", "app.planner.INFO"));
        makeFile(base, "crash/coredump/core.gz", 30 * DAY_MS);
        makeFile(base, "version/version.log.gz", 30 * DAY_MS);
        makeFile(base, "ota/package.log.gz", 30 * DAY_MS);
        makeFile(base, "iot/nested/deep.log.gz", 30 * DAY_MS);
        makeFile(base, "top.log.gz", 30 * DAY_MS);

        const outsideDir = makeTempDir("midea-log-housekeeping-outside-");
        const outsideFile = makeFile(outsideDir, "escape.log.gz", 9 * DAY_MS);
        fs.symlinkSync(outsideDir, path.join(base, "app", "escape"));

        const housekeeping = new MideaLogHousekeeping({basePath: base});
        const candidates = await housekeeping.findCandidates();

        assert.deepStrictEqual(candidates, []);
        assert.ok(fs.existsSync(infoTarget));
        assert.ok(fs.existsSync(outsideFile));
    });

    it("deletes oldest first until usage is at or below the low watermark", async () => {
        const base = makeTempDir();
        const oldest = makeFile(base, "app/a.log.gz", 40 * DAY_MS);
        const second = makeFile(base, "app/b.log.gz", 30 * DAY_MS);
        const third = makeFile(base, "app/c.log.gz", 20 * DAY_MS);
        const newest = makeFile(base, "app/d.log.gz", 10 * DAY_MS);

        const housekeeping = new MideaLogHousekeeping({
            basePath: base,
            getUsage: scriptedUsage([85, 75, 60, 45])
        });
        await housekeeping.runOnce();

        assert.ok(!fs.existsSync(oldest));
        assert.ok(!fs.existsSync(second));
        assert.ok(!fs.existsSync(third));
        assert.ok(fs.existsSync(newest));
    });

    it("does nothing while usage stays below the high watermark", async () => {
        const base = makeTempDir();
        const only = makeFile(base, "app/a.log.gz", 40 * DAY_MS);

        const housekeeping = new MideaLogHousekeeping({basePath: base, getUsage: scriptedUsage([40])});
        await housekeeping.runOnce();

        assert.ok(fs.existsSync(only));
    });

    it("deletes every candidate when usage never drops to the low watermark", async () => {
        const base = makeTempDir();
        const first = makeFile(base, "app/a.log.gz", 40 * DAY_MS);
        const second = makeFile(base, "app/b.log.gz", 30 * DAY_MS);
        const third = makeFile(base, "app/c.log.gz", 20 * DAY_MS);

        const housekeeping = new MideaLogHousekeeping({basePath: base, getUsage: scriptedUsage([95])});
        await housekeeping.runOnce();

        assert.ok(!fs.existsSync(first));
        assert.ok(!fs.existsSync(second));
        assert.ok(!fs.existsSync(third));
    });

    it("skips starting without the log directory and clears the timer on stop", async () => {
        const missingPath = path.join(makeTempDir(), "logs");
        const notStarted = new MideaLogHousekeeping({basePath: missingPath, getUsage: async () => 0});
        notStarted.start();
        assert.strictEqual(notStarted.interval, undefined);
        notStarted.stop();

        const base = makeTempDir();
        const running = new MideaLogHousekeeping({basePath: base, getUsage: async () => 10});
        running.start();
        assert.notStrictEqual(running.interval, undefined);
        running.stop();
        assert.strictEqual(running.interval, undefined);

        await running.runOnce();
    });
});
