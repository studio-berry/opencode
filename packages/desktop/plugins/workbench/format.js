// Sizes, counts and paths as the pages write them.

const UNITS = Object.freeze(["B", "KB", "MB", "GB", "TB", "PB"]);

function bytes(I18n, value) {
    let amount = value;
    let unit = 0;
    while (amount >= 1024 && unit < UNITS.length - 1) {
        amount /= 1024;
        unit++;
    }
    return `${I18n.Number(amount, { maxFraction: unit > 0 && amount < 10 ? 1 : 0 })} ${UNITS[unit]}`;
}

/** How many bytes `text` takes as UTF-8. */
function utf8(text) {
    let size = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x80) {
            size += 1;
        } else if (code < 0x800) {
            size += 2;
        } else if (code >= 0xd800 && code < 0xdc00) {
            size += 4;
            i++;
        } else {
            size += 3;
        }
    }
    return size;
}

/** The server's own estimate: four characters a token. */
function tokens(text) {
    return Math.ceil(text.length / 4);
}

module.exports = { bytes, utf8, tokens };
