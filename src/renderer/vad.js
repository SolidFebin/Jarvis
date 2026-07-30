// Pure Voice Activity Detection gate (no audio/DOM deps, so it's unit-testable).
//
// Feed it one audio chunk at a time with that chunk's RMS energy; it returns the
// list of chunks that should actually be streamed. It drops idle silence but
// preserves a short pre-roll before speech onset and a hangover tail after, so
// words are never clipped.

function createVadGate(cfg) {
    const rmsThreshold = cfg.rmsThreshold;
    const hangoverMs = cfg.hangoverMs;
    const prerollChunks = cfg.prerollChunks;
    const chunkMs = cfg.chunkMs;

    let speaking = false;
    let silenceMs = 0;
    const preroll = [];

    return {
        // Returns an array of chunk payloads to send for this input chunk.
        push(chunk, rms) {
            const out = [];

            if (rms >= rmsThreshold) {
                // Speech: on onset, flush the buffered pre-roll first.
                if (!speaking) {
                    out.push(...preroll);
                    preroll.length = 0;
                    speaking = true;
                }
                silenceMs = 0;
                out.push(chunk);
            } else if (speaking) {
                // Trailing silence within the hangover window: keep streaming.
                out.push(chunk);
                silenceMs += chunkMs;
                if (silenceMs >= hangoverMs) {
                    speaking = false;
                    silenceMs = 0;
                }
            } else {
                // Idle silence: buffer as pre-roll, don't stream.
                preroll.push(chunk);
                if (preroll.length > prerollChunks) preroll.shift();
            }

            return out;
        },
    };
}

module.exports = { createVadGate };
