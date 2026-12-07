/*
 * Klang stand-in for the US Open Sessions prototype.
 *
 * The original Klang (DinahMoe) engine, and this project's config at
 * klangfiles.s3.amazonaws.com/uploads/projects/l1Aoa/, are no longer
 * public. The page only needs the surface that js/index.js calls:
 *
 *   Klang.init(configUrl, ready)
 *   Klang.initIOS()
 *   Klang.context            AudioContext, read for currentTime
 *   Klang.triggerEvent(name, ...args)
 *
 * Events this score sends:
 *   piano_play(midi, velocity)     held piano note
 *   piano_stop(midi, delaySeconds) release that note after delay
 *   glockenspiel(midi, velocity)   one-shot metal bar
 *   pizzicato(midi, velocity)      one-shot plucked string
 *   violins_play(midi)             sustain a section note
 *   violins_stop()                 release the section
 *   strings_volume(amount)         section bus, 0..1
 *   bass(midi)                     root, retriggered on each chord
 *   stop()                         release everything
 *
 * Written pitches sit very low (octave digits 0-4 map to MIDI 0-59),
 * which is what stringToMidi() produces. Each instrument transposes
 * the way a Klang sampler's root/transpose would have, so the bass
 * stays in the bass and the glockenspiel speaks an octave above the piano.
 */
define(function () {
	var Klang = window.Klang = {};

	var TRANSPOSE = {
		piano: 12,
		glockenspiel: 24,
		pizzicato: 12,
		violins: 12,
		bass: 12
	};

	var ctx = null;
	var noiseBuffer = null;
	var stringsGain = null;
	var reverbReturn = null;
	var output = null;

	var pianoNotes = {};
	var violinVoices = [];
	var bassVoice = null;
	var warned = {};

	function clamp(value, min, max) {
		value = +value;
		if (isNaN(value)) return min;
		if (value < min) return min;
		if (value > max) return max;
		return value;
	}

	function midiToFreq(midi) {
		midi = +midi;
		if (isNaN(midi)) return 0;
		return 440 * Math.pow(2, (midi - 69) / 12);
	}

	function makeNoise() {
		var length = ctx.sampleRate * 2;
		var buffer = ctx.createBuffer(1, length, ctx.sampleRate);
		var data = buffer.getChannelData(0);
		for (var i = 0; i < length; i++) {
			data[i] = Math.random() * 2 - 1;
		}
		noiseBuffer = buffer;
	}

	function makeReverb() {
		var seconds = 0.85;
		var length = (ctx.sampleRate * seconds) | 0;
		var impulse = ctx.createBuffer(2, length, ctx.sampleRate);
		for (var channel = 0; channel < 2; channel++) {
			var data = impulse.getChannelData(channel);
			var previous = 0;
			for (var i = 0; i < length; i++) {
				var white = Math.random() * 2 - 1;
				previous = previous * 0.86 + white * 0.14;
				var envelope = Math.pow(1 - i / length, 2.4);
				data[i] = previous * envelope * (channel === 0 ? 1 : 0.92);
			}
		}
		var convolver = ctx.createConvolver();
		convolver.buffer = impulse;
		return convolver;
	}

	function busGain(value) {
		var gain = ctx.createGain();
		gain.gain.value = value;
		return gain;
	}

	function buildGraph() {
		var master = busGain(0.8);
		var pianoBus = busGain(0.34);
		var glockBus = busGain(0.55);
		var pizzBus = busGain(0.9);
		var bassBus = busGain(0.62);
		var violinBus = busGain(0.42);
		stringsGain = busGain(0.55);

		pianoBus.connect(master);
		glockBus.connect(master);
		pizzBus.connect(master);
		bassBus.connect(master);
		violinBus.connect(stringsGain);
		stringsGain.connect(master);

		var dry = busGain(1);
		var wet = busGain(0.12);
		var reverb = makeReverb();
		reverbReturn = busGain(1);
		master.connect(dry);
		master.connect(reverb);
		reverb.connect(reverbReturn);
		reverbReturn.connect(wet);

		var highpass = ctx.createBiquadFilter();
		highpass.type = "highpass";
		highpass.frequency.value = 30;
		highpass.Q.value = 0.7;
		dry.connect(highpass);
		wet.connect(highpass);

		var compressor = ctx.createDynamicsCompressor();
		compressor.threshold.value = -16;
		compressor.knee.value = 12;
		compressor.ratio.value = 4;
		compressor.attack.value = 0.005;
		compressor.release.value = 0.22;
		highpass.connect(compressor);
		compressor.connect(ctx.destination);

		output = compressor;
		Klang.output = output;
		Klang.buses = {
			piano: pianoBus,
			glockenspiel: glockBus,
			pizzicato: pizzBus,
			bass: bassBus,
			violins: violinBus
		};
	}

	function Voice(destination) {
		this.nodes = [];
		this.sources = [];
		this.gain = ctx.createGain();
		this.gain.gain.setValueAtTime(0.0001, ctx.currentTime);
		this.nodes.push(this.gain);
		this.gain.connect(destination);
		this.stopAt = null;
	}

	Voice.prototype.node = function (node) {
		this.nodes.push(node);
		return node;
	};

	Voice.prototype.source = function (node) {
		this.sources.push(node);
		this.nodes.push(node);
		return node;
	};

	Voice.prototype.osc = function (type, freq) {
		var osc = ctx.createOscillator();
		osc.type = type;
		osc.frequency.setValueAtTime(freq, ctx.currentTime);
		return this.source(osc);
	};

	Voice.prototype.noise = function (loop) {
		var source = ctx.createBufferSource();
		source.buffer = noiseBuffer;
		source.loop = loop !== false;
		return this.source(source);
	};

	Voice.prototype.filter = function (type, freq, q) {
		var filter = ctx.createBiquadFilter();
		filter.type = type;
		filter.frequency.setValueAtTime(Math.max(20, Math.min(freq, ctx.sampleRate * 0.45)), ctx.currentTime);
		if (q != null) filter.Q.setValueAtTime(q, ctx.currentTime);
		return this.node(filter);
	};

	Voice.prototype.start = function (when) {
		for (var i = 0; i < this.sources.length; i++) {
			this.sources[i].start(when);
		}
	};

	Voice.prototype.release = function (when, seconds) {
		if (!ctx) return;
		when = Math.max(ctx.currentTime, when || ctx.currentTime);
		seconds = seconds == null ? 0.3 : seconds;
		var gain = this.gain.gain;
		gain.cancelScheduledValues(when);
		gain.setTargetAtTime(0.0001, when, Math.max(0.008, seconds / 3));
		this.scheduleStop(when + seconds * 3 + 0.04);
	};

	Voice.prototype.scheduleStop = function (when) {
		if (this.stopAt != null) return;
		this.stopAt = when;
		for (var i = 0; i < this.sources.length; i++) {
			try {
				this.sources[i].stop(when);
			} catch (error) {}
		}
		var nodes = this.nodes;
		var delay = Math.max(0, (when - ctx.currentTime) * 1000) + 60;
		setTimeout(function () {
			for (var i = 0; i < nodes.length; i++) {
				try {
					nodes[i].disconnect();
				} catch (error) {}
			}
		}, delay);
	};

	function attack(gainParam, when, peak, attackSeconds) {
		gainParam.cancelScheduledValues(when);
		gainParam.setValueAtTime(0, when);
		gainParam.linearRampToValueAtTime(Math.max(0.0001, peak), when + attackSeconds);
	}

	function belowNyquist(freq) {
		return freq > 12 && freq < ctx.sampleRate * 0.45;
	}

	function playPiano(midi, velocity) {
		midi = (+midi) + TRANSPOSE.piano;
		velocity = clamp(velocity, 0, 1);
		if (velocity < 0.02) return;
		var freq = midiToFreq(midi);
		if (!belowNyquist(freq)) return;

		var voice = new Voice(Klang.buses.piano);
		var now = ctx.currentTime;
		var partials = midi < 55 ? 8 : 6;
		var stiffness = clamp(0.00012 + (48 - midi) * 0.000012, 0.00004, 0.0007);
		var amplitudes = [];
		var sum = 0;
		var n;
		for (n = 1; n <= partials; n++) {
			var stretched = n * Math.sqrt(1 + stiffness * n * n);
			var partialFreq = freq * stretched;
			if (!belowNyquist(partialFreq)) break;
			var amp = Math.pow(1 / n, 0.8);
			if (n > 1) amp *= 0.45 + velocity * 0.9;
			if (n === 1 && freq < 90) amp *= 0.35;
			amplitudes.push({ freq: partialFreq, amp: amp, n: n });
			sum += amp;
		}
		for (n = 0; n < amplitudes.length; n++) {
			var partial = amplitudes[n];
			var osc = voice.osc("sine", partial.freq);
			osc.detune.setValueAtTime((Math.random() - 0.5) * 4, now);
			var partialGain = voice.node(ctx.createGain());
			var peak = (partial.amp / sum) * (0.35 + velocity * 0.65);
			var decay = clamp((4.2 / partial.n) * (midi < 48 ? 1.25 : 1), 0.25, 6);
			attack(partialGain.gain, now, peak, 0.008 + partial.n * 0.001);
			partialGain.gain.exponentialRampToValueAtTime(Math.max(0.0001, peak * 0.12), now + decay);
			osc.connect(partialGain);
			partialGain.connect(voice.gain);
		}

		var hammer = voice.noise(true);
		var hammerFilter = voice.filter("bandpass", Math.min(freq * 3, 3500), 0.8);
		var hammerGain = voice.node(ctx.createGain());
		hammerGain.gain.setValueAtTime(0.22 * velocity, now);
		hammerGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.045);
		hammer.connect(hammerFilter);
		hammerFilter.connect(hammerGain);
		hammerGain.connect(voice.gain);

		attack(voice.gain.gain, now, 1, 0.006);
		voice.start(now);

		var list = pianoNotes[midi] || (pianoNotes[midi] = []);
		list.push(voice);
		if (list.length > 4) {
			list.shift().release(now, 0.05);
		}
		setTimeout(function () {
			if (voice.stopAt == null) voice.release(ctx.currentTime, 0.4);
		}, 8000);
	}

	function stopPiano(midi, delay) {
		midi = (+midi) + TRANSPOSE.piano;
		var list = pianoNotes[midi];
		if (!list || !list.length) return;
		var voice = list.shift();
		var when = ctx.currentTime + Math.max(0, +delay || 0);
		voice.release(when, 0.28);
	}

	function playGlock(midi, velocity) {
		midi = (+midi) + TRANSPOSE.glockenspiel;
		velocity = clamp(velocity == null ? 0.8 : velocity, 0, 1);
		if (velocity < 0.02) return;
		var freq = midiToFreq(midi);
		if (!belowNyquist(freq)) return;

		var voice = new Voice(Klang.buses.glockenspiel);
		var now = ctx.currentTime;
		var carrier = voice.osc("sine", freq);
		var modulator = voice.osc("sine", freq * 3.98);
		var modAmount = voice.node(ctx.createGain());
		modAmount.gain.setValueAtTime(freq * 3.2 * (0.6 + velocity), now);
		modAmount.gain.exponentialRampToValueAtTime(0.5, now + 0.55);
		modulator.connect(modAmount);
		modAmount.connect(carrier.frequency);

		var ting = voice.osc("sine", freq * 2.76);
		var tingGain = voice.node(ctx.createGain());
		attack(tingGain.gain, now, 0.18 * velocity, 0.004);
		tingGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);
		ting.connect(tingGain);
		tingGain.connect(voice.gain);

		var strike = voice.noise(true);
		var strikeFilter = voice.filter("highpass", Math.min(freq * 2, 4000), 0.7);
		var strikeGain = voice.node(ctx.createGain());
		strikeGain.gain.setValueAtTime(0.08 * velocity, now);
		strikeGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.03);
		strike.connect(strikeFilter);
		strikeFilter.connect(strikeGain);
		strikeGain.connect(voice.gain);

		carrier.connect(voice.gain);
		attack(voice.gain.gain, now, 0.55 * (0.4 + velocity), 0.003);
		voice.gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.7);
		voice.start(now);
		voice.scheduleStop(now + 1.9);
	}

	function playPizz(midi, velocity) {
		midi = (+midi) + TRANSPOSE.pizzicato;
		velocity = clamp(velocity == null ? 0.8 : velocity, 0, 1);
		if (velocity < 0.02) return;
		var freq = midiToFreq(midi);
		if (!belowNyquist(freq)) return;

		var voice = new Voice(Klang.buses.pizzicato);
		var now = ctx.currentTime;

		var delay = voice.node(ctx.createDelay(1));
		delay.delayTime.setValueAtTime(1 / freq, now);
		var feedbackFilter = voice.filter("lowpass", Math.min(freq * 6, 5000), 0.4);
		var feedback = voice.node(ctx.createGain());
		feedback.gain.value = 0.9;
		var excite = voice.noise(true);
		var exciteGain = voice.node(ctx.createGain());
		exciteGain.gain.setValueAtTime(0.8 * velocity, now);
		exciteGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.02);
		excite.connect(exciteGain);
		exciteGain.connect(delay);
		delay.connect(feedbackFilter);
		feedbackFilter.connect(feedback);
		feedback.connect(delay);
		var ksOut = voice.node(ctx.createGain());
		ksOut.gain.value = 2.4;
		feedbackFilter.connect(ksOut);
		ksOut.connect(voice.gain);

		var snap = voice.noise(true);
		var snapFilter = voice.filter("bandpass", Math.min(freq * 3, 2500), 1.2);
		var snapGain = voice.node(ctx.createGain());
		snapGain.gain.setValueAtTime(0.4 * velocity, now);
		snapGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.05);
		snap.connect(snapFilter);
		snapFilter.connect(snapGain);
		snapGain.connect(voice.gain);

		var body = voice.osc("triangle", freq);
		var bodyGain = voice.node(ctx.createGain());
		attack(bodyGain.gain, now, 0.4 * velocity, 0.004);
		bodyGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.4);
		body.connect(bodyGain);
		bodyGain.connect(voice.gain);

		attack(voice.gain.gain, now, 0.85, 0.003);
		voice.gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.75);
		voice.start(now);
		voice.scheduleStop(now + 1.05);
	}

	function playViolin(midi) {
		midi = (+midi) + TRANSPOSE.violins;
		var freq = midiToFreq(midi);
		if (!belowNyquist(freq)) return;

		var voice = new Voice(Klang.buses.violins);
		var now = ctx.currentTime;
		var partials = [1, 0.55, 0.32, 0.2, 0.12, 0.07];
		var voiceCount = 2;
		var v, n;
		for (v = 0; v < voiceCount; v++) {
			var drift = (v - 0.5) * 9;
			var vibrato = voice.osc("sine", 4.6 + Math.random() * 0.8);
			var vibratoAmount = voice.node(ctx.createGain());
			vibratoAmount.gain.value = 5;
			vibrato.connect(vibratoAmount);
			for (n = 0; n < partials.length; n++) {
				var partialFreq = freq * (n + 1);
				if (!belowNyquist(partialFreq)) break;
				var osc = voice.osc("sine", partialFreq);
				osc.detune.setValueAtTime(drift + (Math.random() - 0.5) * 4, now);
				vibratoAmount.connect(osc.detune);
				var partialGain = voice.node(ctx.createGain());
				partialGain.gain.value = partials[n] / voiceCount;
				osc.connect(partialGain);
				partialGain.connect(voice.gain);
			}
		}

		var open = Math.min(5200, Math.max(1800, freq * 4));
		var startCut = Math.max(freq * 1.8, 1200);
		var air = voice.filter("lowpass", startCut, 0.5);
		voice.gain.disconnect();
		voice.gain.connect(air);
		air.connect(Klang.buses.violins);
		air.frequency.setValueAtTime(startCut, now);
		air.frequency.exponentialRampToValueAtTime(open, now + 0.4);

		attack(voice.gain.gain, now, 0.6, 0.16);
		voice.start(now);
		violinVoices.push(voice);
	}

	function stopViolins() {
		var now = ctx.currentTime;
		for (var i = 0; i < violinVoices.length; i++) {
			violinVoices[i].release(now, 0.45);
		}
		violinVoices = [];
	}

	function playBass(midi) {
		midi = (+midi) + TRANSPOSE.bass;
		var freq = midiToFreq(midi);
		if (!belowNyquist(freq)) return;
		var now = ctx.currentTime;
		if (bassVoice) bassVoice.release(now, 0.06);

		var voice = new Voice(Klang.buses.bass);
		var sub = voice.osc("sine", freq);
		var subGain = voice.node(ctx.createGain());
		subGain.gain.value = freq < 70 ? 0.35 : 0.7;
		sub.connect(subGain);
		subGain.connect(voice.gain);

		var octave = voice.osc("sine", freq * 2);
		var octaveGain = voice.node(ctx.createGain());
		octaveGain.gain.value = freq < 70 ? 0.75 : 0.4;
		octave.connect(octaveGain);
		octaveGain.connect(voice.gain);

		var growl = voice.osc("triangle", freq * 3);
		var growlGain = voice.node(ctx.createGain());
		growlGain.gain.setValueAtTime(0.22, now);
		growlGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.4);
		growl.connect(growlGain);
		growlGain.connect(voice.gain);

		var pluck = voice.noise(true);
		var pluckFilter = voice.filter("bandpass", Math.min(freq * 4, 800), 2);
		var pluckGain = voice.node(ctx.createGain());
		pluckGain.gain.setValueAtTime(0.16, now);
		pluckGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.04);
		pluck.connect(pluckFilter);
		pluckFilter.connect(pluckGain);
		pluckGain.connect(voice.gain);

		attack(voice.gain.gain, now, 0.48, 0.01);
		voice.gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.55);
		voice.start(now);
		voice.scheduleStop(now + 1.75);
		bassVoice = voice;
	}

	function setStringsVolume(amount) {
		if (!stringsGain) return;
		var now = ctx.currentTime;
		var gain = stringsGain.gain;
		amount = clamp(amount, 0, 1);
		gain.cancelScheduledValues(now);
		gain.setValueAtTime(gain.value, now);
		gain.setTargetAtTime(amount, now, 0.12);
	}

	function stopAll() {
		var now = ctx.currentTime;
		var midi, list, i;
		for (midi in pianoNotes) {
			if (!pianoNotes.hasOwnProperty(midi)) continue;
			list = pianoNotes[midi];
			for (i = 0; i < list.length; i++) list[i].release(now, 0.06);
		}
		pianoNotes = {};
		stopViolins();
		if (bassVoice) {
			bassVoice.release(now, 0.05);
			bassVoice = null;
		}
		if (reverbReturn) {
			var reverbGain = reverbReturn.gain;
			reverbGain.cancelScheduledValues(now);
			reverbGain.setValueAtTime(0, now);
			reverbGain.linearRampToValueAtTime(1, now + 0.4);
		}
	}

	function unlock() {
		if (ctx && ctx.state === "suspended") {
			ctx.resume();
		}
	}

	Klang.init = function (url, ready, progress) {
		if (progress) progress(0);
		if (!ctx) {
			var AudioCtx = window.AudioContext || window.webkitAudioContext;
			if (!AudioCtx) {
				if (ready) ready(false);
				return;
			}
			ctx = Klang.context = new AudioCtx();
			makeNoise();
			buildGraph();
			window.addEventListener("pointerdown", unlock, true);
			window.addEventListener("touchend", unlock, true);
			window.addEventListener("keydown", unlock, true);
		}
		if (progress) progress(100);
		if (ready) ready(true);
	};

	Klang.initIOS = function () {
		unlock();
		if (!ctx) return;
		var buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
		var source = ctx.createBufferSource();
		source.buffer = buffer;
		source.connect(ctx.destination);
		try {
			source.start(0);
		} catch (error) {}
	};

	Klang.triggerEvent = function (name, a, b) {
		if (!ctx || !name) return;
		switch (name) {
			case "stop":
				stopAll();
				break;
			case "strings_volume":
				setStringsVolume(a);
				break;
			case "violins_stop":
				stopViolins();
				break;
			case "violins_play":
				playViolin(a);
				break;
			case "bass":
				playBass(a);
				break;
			case "piano_play":
				playPiano(a, b);
				break;
			case "piano_stop":
				stopPiano(a, b);
				break;
			case "glockenspiel":
				playGlock(a, b);
				break;
			case "pizzicato":
				playPizz(a, b);
				break;
			default:
				if (!warned[name] && window.console && console.warn) {
					warned[name] = true;
					console.warn("Klang has no event named \"" + name + "\"");
				}
		}
	};

	return Klang;
});
