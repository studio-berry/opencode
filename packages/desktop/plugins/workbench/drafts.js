// Text that is not saved yet, kept in the plugin's store so it outlives the page, the window and a
// sleeping plugin. Only instructions and skills are kept here, never environment variables.

// A longer text stays in memory only.
const LIMIT = 400_000;
const DELAY = 0.8;

function create(store) {
    const saved = store.Get();
    const drafts = new Map(Object.entries(saved !== null && typeof saved === "object" ? saved : {}));
    const touched = new Set();
    let timer = null;

    function flush() {
        if (timer !== null) {
            task.cancel(timer);
            timer = null;
        }
        if (touched.size === 0) {
            return;
        }
        // Another window may have written its own drafts since.
        const next = { ...store.Get() };
        for (const key of touched) {
            const draft = drafts.get(key);
            if (draft === undefined || JSON.stringify(draft).length > LIMIT) {
                delete next[key];
            } else {
                next[key] = draft;
            }
        }
        touched.clear();
        store.Set(next);
    }

    function touch(key) {
        touched.add(key);
        if (timer === null) {
            timer = task.delay(DELAY, () => {
                timer = null;
                flush();
            });
        }
    }

    return {
        get: (key) => drafts.get(key),
        set(key, draft) {
            drafts.set(key, draft);
            touch(key);
        },
        drop(key) {
            if (drafts.delete(key)) {
                touch(key);
            }
        },
        flush,
    };
}

module.exports = { create };
