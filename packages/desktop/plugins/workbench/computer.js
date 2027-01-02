// The This computer page: what the machine the server runs on has, which local models it could
// run, and what OpenCode keeps on its disk.

const ui = require("@opencode/ui");
const rpc = require("./rpc.js");
const format = require("./format.js");
const kit = require("./parts.js");

const FITS = Object.freeze({ graphics: "computer.fits.graphics", memory: "computer.fits.memory", none: "computer.fits.none" });

function create(env) {
    const { I18n, Servers, calls, projects, parts, rev } = env;
    const relocation = require("./relocation.js").create(env);
    const T = (key, args) => I18n.T(key, args);
    const computer = rpc.resource((where) => calls.read("computer", {}, where), () => rev.Fire());
    const storage = rpc.resource((where) => calls.read("storage", {}, where), () => rev.Fire());
    const size = (value) => format.bytes(I18n, value);

    function fact(id, title, value, description) {
        return ui.settingsRow(
            { id: `workbench-${id}`, title, description },
            kit.text(value, kit.MUTED, { color: "text-base", dir: "auto", textAlign: "end", maxW: 320, selectable: true })
        );
    }

    function graphics(value) {
        if (value.graphics.length === 0) {
            return [fact("graphics", T("computer.graphics"), T("computer.noGraphics"))];
        }
        return value.graphics.map((card, index) => fact(
            index === 0 ? "graphics" : `graphics-${index}`,
            T("computer.graphics"),
            card.name,
            card.shared ? T("computer.sharedMemory") : card.bytes === undefined ? undefined : T("computer.ownMemory", { size: size(card.bytes) })
        ));
    }

    function hardware(value) {
        return ui.settingsList({ key: "workbench-computer-list", title: T("computer.hardware") }, [
            fact("processor", T("computer.processor"), value.processor, T("computer.cores", { count: value.cores })),
            fact("memory", T("computer.memory"), size(value.memory), T("computer.free", { size: size(value.free) })),
            ...graphics(value),
            fact("system", T("computer.system"), value.system),
        ]);
    }

    function fits(value) {
        return kit.group("setting-workbench-fits", [
            kit.text(T("computer.fits.title"), kit.TITLE, { role: "heading" }),
            kit.text(value.usable > 0 ? T("computer.fits.about", { size: size(value.usable) }) : T("computer.fits.slow"), kit.MUTED),
            ui.table({
                key: "workbench-fits-table",
                label: T("computer.fits.title"),
                w: "full",
                columns: [
                    { key: "size", title: T("computer.fits.size") },
                    { key: "needs", title: T("computer.fits.needs") },
                    { key: "where", title: T("computer.fits.where") },
                ],
                rows: value.fits.map((fit) => ({
                    id: String(fit.size),
                    size: T("computer.fits.billions", { size: I18n.Number(fit.size) }),
                    needs: size(fit.needs),
                    where: T(FITS[fit.where] || FITS.none),
                })),
            }),
            kit.text(T("computer.fits.note"), kit.NOTE),
        ], 8);
    }

    function folders(value) {
        return ui.settingsList({ key: "workbench-storage-list", title: T("storage.title") }, [
            ui.settingsRow(
                { id: "workbench-disk", title: T("storage.disk"), description: T("storage.free", { free: size(value.free), total: size(value.total) }) },
                ui.progressBar({
                    key: "workbench-disk-bar",
                    label: T("storage.disk"),
                    w: 120,
                    value: value.total > 0 ? value.total - value.free : 0,
                    max: Math.max(1, value.total),
                    tone: value.total > 0 && value.free / value.total < 0.1 ? "warning" : "neutral",
                })
            ),
            ...value.folders.map((folder) => kit.row({
                id: `workbench-storage-${folder.id}`,
                title: T(`storage.${folder.id}`),
                lines: [
                    kit.text(T(`storage.${folder.id}About`), kit.MUTED),
                    kit.text(folder.path, kit.PATH),
                ],
                controls: [
                    kit.text(folder.complete ? size(folder.bytes) : T("storage.atLeast", { size: size(folder.bytes) }), kit.MUTED, {
                        color: "text-base",
                        tabular: true,
                        noWrap: true,
                        wrap: false,
                    }),
                    parts.reveal(`workbench-storage-${folder.id}-reveal`, folder.path),
                ].filter((node) => node != null),
            })),
        ]);
    }

    return {
        render() {
            const where = projects.everywhere();
            const machine = computer.read(where);
            const disk = storage.read(where);
            const server = parts.local() ? null : Servers.List().find((item) => item.key === where.server);
            const same = kit.same(machine, disk);
            return kit.page("workbench-computer-page", [
                server ? kit.notice({ key: "workbench-computer-remote", tone: "info", text: T("computer.remote", { name: server.name }) }) : null,
                parts.waiting("workbench-computer", machine, () => {
                    computer.reload(where);
                    if (same) {
                        storage.reload(where);
                    }
                }),
                machine.value === undefined ? null : hardware(machine.value),
                machine.value === undefined || machine.value.fits.length === 0 ? null : fits(machine.value),
                // One notice is enough when both failed the same way.
                same ? null : parts.waiting("workbench-storage", disk, () => storage.reload(where)),
                disk.value === undefined ? null : folders(disk.value),
                relocation.render(),
            ]);
        },
        refresh() {
            computer.refresh(projects.everywhere());
            storage.refresh(projects.everywhere());
            relocation.refresh();
        },
        clear() {
            computer.clear();
            storage.clear();
            relocation.clear();
        },
    };
}

module.exports = { create };
