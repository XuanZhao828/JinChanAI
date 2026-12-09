`voice-silence-1s.opus` and `voice-silence-61s.opus` are generated Ogg/Opus
silence fixtures, not recordings. They contain 50 standard Opus silence
packets (`f8 ff fe`, 20 ms each) per second, a mono OpusHead at 48 kHz,
zero pre-skip, empty OpusTags, and valid Ogg page CRCs/granule positions.

They exercise real decoding to 16 kHz signed 16-bit PCM and enforcement
of the 60-second limit even when a message's declared duration is false.
