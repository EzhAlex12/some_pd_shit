"use strict";

const HZ = 25;
const CALIBRATION = 8;
const DURATION = 72;
const ENTER = 3.5;
const EXIT = 2.2;
const TONES = Array.from({ length: 53 }, (_, i) => i - 26).filter(k => k !== 0);

function randomGenerator(seed) {
    return () => {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        return seed / 4294967296;
    };
}

// Sum complex propagation paths, then keep the amplitude of each active tone.
// Truth is generated independently of the detector and is used only for scoring.
function simulate(seed) {
    const random = randomGenerator(seed);
    const path = (strength, delay) => ({ strength, delay, phase: random() * 2 * Math.PI });
    const background = [path(17, 0), path(7, 0.057), path(4, 0.113)];
    const human = path(2.5 + random() * 3, 0.026 + random() * 0.17);
    const arrival = 13 + 6 * random();
    const departure = 49 + 8 * random();
    const gapStart = 32 + 8 * random();
    return Array.from({ length: DURATION * HZ }, (_, index) => {
        const t = index / HZ;
        const occupied = t >= arrival && t < departure;
        const strength = Math.max(0, Math.min(1, (t - arrival) / 1.5, (departure - t) / 1.5));
        const moving = occupied && (t < arrival + 3 || t > departure - 3);
        const phase = human.phase + (moving ? 0.9 * Math.sin(6 * t) : 0.04 * Math.sin(1.8 * t));
        const amplitudes = TONES.map(k => {
            const humanAngle = phase + k * human.delay;
            let real = strength * human.strength * Math.cos(humanAngle);
            let imag = strength * human.strength * Math.sin(humanAngle);
            for (const p of background) {
                const angle = p.phase + k * p.delay + 0.025 * Math.sin(t / 11 + p.phase);
                real += p.strength * Math.cos(angle);
                imag += p.strength * Math.sin(angle);
            }
            const gain = 1 + 0.025 * Math.sin(t / 8) + 0.015 * Math.sin(13 * t);
            return Math.max(0, gain * Math.hypot(real, imag) + 1.4 * (random() - 0.5));
        });
        const missing = (t >= gapStart && t < gapStart + 2) || random() < 0.035;
        return { t, occupied, moving, amplitudes: missing ? null : amplitudes };
    });
}

function readCsv(source) {
    const [header, ...rows] = source.trim().split(/\r?\n/);
    const columns = header.replace(/^\uFEFF/, "").split(",");
    const time = columns.indexOf("time");
    const occupied = columns.indexOf("occupied");
    const direct = TONES.map(k => columns.indexOf(`tone_${k}`));
    const bins = TONES.map(k => columns.indexOf(`sub_${(k + 64) % 64}`));
    const channels = direct.every(i => i >= 0) ? direct : bins;
    if (time < 0 || channels.some(i => i < 0) || !rows.length) {
        throw new Error("Нужен CSV из PD_3/datasets или single_csi.py --save.");
    }
    const frames = [];
    let start, previous = -Infinity;
    for (const [index, row] of rows.entries()) {
        const fields = row.split(",");
        const stamp = Number(fields[time]);
        const values = channels.map(i => fields[i]);
        const present = values.some(value => value !== "");
        if (fields.length !== columns.length || fields[time] === "" ||
            !Number.isFinite(stamp) || stamp <= previous ||
            (present && values.some(value => value === "" || !Number.isFinite(Number(value)) || Number(value) < 0)) ||
            (occupied >= 0 && !["0", "1"].includes(fields[occupied]))) {
            throw new Error(`Некорректная строка CSV ${index + 2}.`);
        }
        start ??= stamp;
        const t = stamp - start;
        if (stamp - previous > 0.501 && Number.isFinite(previous)) {
            frames.push({ t: previous - start + 0.501, occupied: null, amplitudes: null });
        }
        frames.push({
            t, occupied: occupied < 0 ? null : fields[occupied] === "1",
            amplitudes: present ? values.map(Number) : null,
        });
        previous = stamp;
    }
    if (frames.at(-1).t <= CALIBRATION) throw new Error("Нужно больше 8 секунд записи.");
    return frames;
}

function detect(frames) {
    const count = frames.find(frame => frame.amplitudes)?.amplitudes.length ?? 0;
    const mean = new Float64Array(count);
    const squares = new Float64Array(count);
    const smooth = new Float64Array(count);
    let samples = 0;
    let lastSample = -Infinity;
    let lastScore = null;
    let occupied = false;
    let pendingSince = null;
    return frames.map(({ t, amplitudes }) => {
        if (t < CALIBRATION) {
            if (amplitudes) {
                samples++;
                amplitudes.forEach((value, i) => {
                    const delta = value - mean[i];
                    mean[i] += delta / samples;
                    squares[i] += delta * (value - mean[i]);
                });
            }
            return { state: "calibrating", score: null };
        }
        if (!count || samples < HZ * CALIBRATION / 2) return { state: "missing", score: null };
        const stale = t - lastSample > 0.5;
        if (stale) pendingSince = null;
        if (amplitudes) {
            const alpha = stale ? 1 : 1 - Math.exp(-(t - lastSample) / 0.65);
            lastSample = t;
            let sum = 0;
            amplitudes.forEach((value, i) => {
                smooth[i] += alpha * (value - smooth[i]);
                const scale = Math.max(0.45, Math.sqrt(squares[i] / (samples - 1)));
                sum += ((smooth[i] - mean[i]) / scale) ** 2;
            });
            lastScore = Math.sqrt(sum / count);
            const crossed = occupied ? lastScore < EXIT : lastScore > ENTER;
            if (crossed) {
                pendingSince ??= t;
                if (t - pendingSince >= (occupied ? 1.5 : 0.8)) {
                    occupied = !occupied;
                    pendingSince = null;
                }
            } else {
                pendingSince = null;
            }
        } else if (stale) {
            return { state: "missing", score: null };
        }
        return { state: occupied ? "occupied" : "empty", score: lastScore };
    });
}

function evaluate() {
    let still = 0, caught = 0, empty = 0, falseAlarm = 0, missing = 0, scored = 0;
    let recovered = 0;
    const seeds = 20;
    for (let seed = 101; seed < 101 + seeds; seed++) {
        const frames = simulate(seed);
        const predictions = detect(frames);
        const entry = frames.find(f => f.occupied).t;
        const exit = frames.find(f => f.t > entry && !f.occupied).t;
        let tailEmpty = true;
        frames.forEach((frame, i) => {
            if (frame.t < CALIBRATION) return;
            const { state } = predictions[i];
            scored++;
            if (frame.t >= exit + 4 && state !== "empty") tailEmpty = false;
            if (state === "missing") {
                missing++;
                return;
            }
            if (frame.occupied && !frame.moving) {
                still++;
                if (state === "occupied") caught++;
            }
            if (!frame.occupied && (frame.t < entry - 3 || frame.t >= exit + 4)) {
                empty++;
                if (state === "occupied") falseAlarm++;
            }
        });
        if (tailEmpty) recovered++;
    }
    return { still, caught, empty, falseAlarm, missing, scored, recovered, seeds };
}

if (typeof module !== "undefined") module.exports = { simulate, detect, evaluate, readCsv, TONES };

if (typeof document !== "undefined") {
    const get = id => document.getElementById(id);
    const status = get("status");
    const chart = get("chart");
    const ctx = chart.getContext("2d");
    const labels = { calibrating: "Калибровка пустой зоны", occupied: "Занято", empty: "Пусто", missing: "Нет данных" };
    let frames, predictions, time, previous, playing, scale, animation, duration, recording;
    let fileRevision = 0;

    function draw() {
        let low = 0, high = frames.length;
        while (high - low > 1) {
            const middle = Math.floor((high + low) / 2);
            if (frames[middle].t <= time) low = middle;
            else high = middle;
        }
        const index = low;
        const { state, score } = predictions[index];
        const label = labels[state];
        if (status.textContent !== label) status.textContent = label;
        get("position").textContent = `${time.toFixed(1)} / ${duration.toFixed(1)} с · Отклонение ${score?.toFixed(2) ?? "—"}`;
        const width = chart.width - 124;
        const x = t => 110 + width * t / duration;
        const y = value => 190 - 165 * value / scale;
        ctx.clearRect(0, 0, chart.width, chart.height);
        ctx.font = "14px system-ui";
        ctx.fillStyle = "#b6c9d8";
        ctx.fillText("Отклонение", 5, 23);
        for (let i = 0; i <= 6; i++) {
            const t = duration * i / 6;
            ctx.fillText(`${Math.round(t)} с`, x(t) - 12, 216);
        }
        for (const threshold of [ENTER, EXIT]) {
            ctx.strokeStyle = "#ffc47b";
            ctx.setLineDash([5, 5]);
            ctx.beginPath();
            ctx.moveTo(x(0), y(threshold));
            ctx.lineTo(x(duration), y(threshold));
            ctx.stroke();
            ctx.fillText(threshold.toFixed(1), 78, y(threshold) + 4);
        }
        ctx.setLineDash([]);
        ctx.strokeStyle = "#61d4ff";
        ctx.beginPath();
        let connected = false;
        for (let i = 0; i <= index; i++) {
            const value = predictions[i].score;
            if (value === null) {
                connected = false;
                continue;
            }
            if (connected) ctx.lineTo(x(frames[i].t), y(value));
            else ctx.moveTo(x(frames[i].t), y(value));
            connected = true;
        }
        ctx.stroke();
        for (const [row, label, color, active] of [
            [237, frames[0].occupied === null ? "Без разметки" : "Разметка", "#b5a6ff", i => frames[i].occupied],
            [264, "Детектор", "#57d6a5", i => predictions[i].state === "occupied"],
        ]) {
            ctx.fillStyle = "#b6c9d8";
            ctx.fillText(label, 5, row + 11);
            ctx.fillStyle = "#263644";
            ctx.fillRect(x(0), row, width, 13);
            for (let i = 0; i <= index; i++) {
                ctx.fillStyle = active(i) ? color : row === 264 && predictions[i].state === "missing" ? "#db8c43" : "#263644";
                const end = Math.min(time, frames[i + 1]?.t ?? duration);
                ctx.fillRect(x(frames[i].t), row, x(end) - x(frames[i].t) + 0.1, 13);
            }
        }
    }

    function reset() {
        cancelAnimationFrame(animation);
        const seed = get("seed");
        if (!seed.checkValidity() || !seed.value) seed.value = "42";
        frames = recording?.frames ?? simulate(Number(seed.value));
        duration = recording ? frames.at(-1).t : DURATION;
        get("source").textContent = recording ? `CSV · ${recording.name}` : "Синтетика · 1 радиолинк · 25 Гц";
        predictions = detect(frames);
        scale = Math.max(ENTER + 1, ...predictions.map(p => p.score ?? 0));
        time = 0;
        previous = null;
        playing = false;
        get("play").textContent = "Старт";
        draw();
    }

    function tick(now) {
        if (!playing) return;
        if (previous !== null) time = Math.min(duration, time + (now - previous) / 1000 * Number(get("speed").value));
        previous = now;
        draw();
        if (time < duration) animation = requestAnimationFrame(tick);
        else {
            playing = false;
            get("play").textContent = "Повторить";
        }
    }

    get("reset").onclick = reset;
    get("seed").onchange = () => {
        fileRevision++;
        recording = null;
        get("file").value = "";
        get("error").textContent = "";
        reset();
    };
    get("file").onchange = async () => {
        const revision = ++fileRevision;
        const file = get("file").files[0];
        if (!file) return;
        try {
            const frames = readCsv(await file.text());
            if (revision !== fileRevision) return;
            recording = { name: file.name, frames };
            get("error").textContent = "";
            reset();
        } catch (error) {
            if (revision !== fileRevision) return;
            get("error").textContent = error.message;
            get("file").value = "";
        }
    };
    get("play").onclick = () => {
        if (time >= duration) reset();
        playing = !playing;
        previous = null;
        get("play").textContent = playing ? "Пауза" : "Продолжить";
        if (playing) animation = requestAnimationFrame(tick);
        else cancelAnimationFrame(animation);
    };
    get("evaluate").onclick = () => {
        const m = evaluate();
        const percent = (count, total) => (100 * count / total).toFixed(1) + "%";
        get("metrics").textContent = `Неподвижное присутствие — ${percent(m.caught, m.still)} времени с данными. Ложная занятость в пустой зоне — ${percent(m.falseAlarm, m.empty)}. Возврат в пустую зону за 4 с — ${m.recovered}/${m.seeds}. Нет данных — ${percent(m.missing, m.scored)} времени после калибровки.`;
    };
    reset();
}
