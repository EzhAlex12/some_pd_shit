"use strict";

const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { simulate, TONES, evaluate } = require("./presence_mvp.js");

for (const seed of [42, 101]) {
    const rows = [["time", "occupied", ...TONES.map(k => `tone_${k}`)].join(",")];
    for (const frame of simulate(seed)) {
        const values = frame.amplitudes?.map(value => value.toFixed(4)) ?? TONES.map(() => "");
        rows.push([frame.t.toFixed(3), Number(frame.occupied), ...values].join(","));
    }
    writeFileSync(join(__dirname, "datasets", "synthetic", `seed_${seed}.csv`), rows.join("\n") + "\n");
}
console.log(evaluate());
