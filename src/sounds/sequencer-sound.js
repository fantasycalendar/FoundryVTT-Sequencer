import SequencerAnimationEngine from "../modules/sequencer-animation-engine.js";
import * as lib from "../lib/lib.js";
import SequenceManager from "../modules/sequence-manager.js";
import * as canvaslib from "../lib/canvas-lib.js";
import * as soundlib from "../lib/sound-lib.js";
import { SequencerFileBase } from "../modules/sequencer-file.js";
import CONSTANTS from "../constants.js";
import flagManager from "../utils/flag-manager.js";
import SequencerSoundManager from "../modules/sequencer-sound-manager.js";


export const SOUND_STATES = {
	STARTING: 0,
	PLAYING: 1,
	ENDING: 2,
	ENDED: 3
}

const global_sound_mixin = (base_class) =>
	class extends base_class {
		get playData() {
			return {
				...this.data.locationOptions,
				...this.playbackOptions,
				volume: this.data.fadeIn ? 0 : this.data.volume,
			};
		}

		async playSound(){
			this.sound.play(this.playData);
		}
	}

const placed_sound_mixin = (base_class) =>
	class extends base_class {

		movementDuration = 0;

		/**
		 * The point sound source from the most recent volume calculation, used to draw the sound's radius.
		 */
		soundSource = null;

		constructor(...args) {
			super(...args);
			if (this.isSourceDestroyed) {
				this.stop();
			}
		}

		get volume_property() {
			return "volume_multiplier";
		}

		/**
		 * The radius in scene units, defaulting to 5 grid squares.
		 *
		 * @returns {number}
		 */
		get radius() {
			return this.data.locationOptions?.radius ?? canvas.grid.distance * 5;
		}

		async load(){
			await super.load();
			this.movementDuration = this.totalDuration;
			if(this.moveTowards) {
				if (this.data.moveSpeed) {
					const distance = canvaslib.distance_between(
						this.sourcePosition,
						this.targetPosition
					);
					this.movementDuration = (distance / this.data.moveSpeed) * 1000;
				}
				if (this.creationTimeDelta > this.movementDuration) {
					this.position = this.targetPosition;
				}
			}
		}

		async playSound() {
			const playback = this._computePlayback();
			this._updatePositionalEffects(playback.muffled);
			await this.sound.play({
				loop: false,
				...this.playbackOptions,
				volume: playback.volume * this.sound.volume_multiplier
			});
		}

		update() {
			if (this.state !== SOUND_STATES.PLAYING) return;

			const playback = this._computePlayback();

			if (this._updatePositionalEffects(playback.muffled)) {
				this.sound.applyEffects(this.sound.effects);
			}

			this.sound.volume = playback.volume * this.sound.volume_multiplier;

			if(this.data.panSound) {
				const currentTime = this.sound.context.currentTime;
				this.panner.pan.cancelScheduledValues(currentTime);
				this.panner.pan.setValueAtTime(this.panner.pan.value, currentTime);
				this.panner.pan.linearRampToValueAtTime(playback.pan, currentTime + 0.03);
			}
		}

		/**
		 * Works out the volume, muffled state, and stereo pan for the loudest listener.
		 * A volume of 0 means no listener can hear the sound right now.
		 *
		 * @returns {{volume: number, muffled: boolean, pan: number}}
		 * @private
		 */
		_computePlayback() {
			let {
				easing = true,
				walls = false,
				gmAlways = false,
				sourceData
			} = this.data.locationOptions ?? {};

			const sourcePosition = this.sourcePosition;

			// Reuse a single empty fallback so the per-frame cache in
			// _resolveLevelForSourceData stays hot.
			sourceData ??= (this._emptySourceData ??= {});
			const resolvedSourceData = this._resolveLevelForSourceData(sourceData, sourcePosition);

			const source = new CONFIG.Canvas.soundSourceClass({ object: null });
			source.initialize({
				x: sourcePosition.x,
				y: sourcePosition.y,
				elevation: sourcePosition.elevation ?? 0,
				radius: canvas.dimensions.distancePixels * this.radius,
				walls,
				...resolvedSourceData
			});
			this.soundSource = source;

			const config = { sound: this.sound, source, listener: undefined, volume: 0, walls, muffled: false, pan: 0 };

			const volume = this.data.volume ?? 0.8;
			const listeners = (gmAlways && game.user.isGM) ? [sourcePosition] : canvas.sounds.getListenerPositions();
			for (const listener of listeners) {
				const listenerVolume = volume * source.getVolumeMultiplier(listener, { easing });
				if (listenerVolume > config.volume) {
					Object.assign(config, { listener, volume: listenerVolume });
				}
			}

			if (this.data.panSound?.active && config.listener) {
				const ray = new foundry.canvas.geometry.Ray(config.listener, sourcePosition);
				if (ray.distance > 0) {
					const normalizedX = ray.dx / ray.distance; // -1..1

					const pannedValue = soundlib.ease_pan_value(normalizedX, 1.6);
					let panEaseFactor = 1.0;

					if (this.data.panSound?.innerEaseDistance > 0) {
						const innerEaseDistance = this.data.panSound?.innerEaseDistance || 0;
						const outerEaseDistance = (
							this.data.panSound?.outerEaseDistance || Math.min(innerEaseDistance * 2, this.radius)
						);
						const innerEaseDistancePixels = (innerEaseDistance / canvas.grid.distance) * canvas.grid.size;
						const outerEaseDistancePixels = (outerEaseDistance / canvas.grid.distance) * canvas.grid.size;
						panEaseFactor = soundlib.calculate_pan_factor(ray.distance, innerEaseDistancePixels, outerEaseDistancePixels);
					}

					// Within the ease distance => closer to 0, beyond it => full pan
					config.pan = pannedValue * panEaseFactor;
				}
			}

			const configuredVolume = config.volume;
			canvas.sounds._configurePlayback(config);
			if (config.listener) {
				config.volume = configuredVolume;
			}

			if (this.data.attachTo?.active && this.sourceDocument.hidden) {
				config.volume = 0;
			}

			return config;
		}

		/**
		 * Applies the muffled effect while the sound is muffled and the base effect otherwise, and adds the
		 * stereo panner when panning is enabled.
		 *
		 * @param {boolean} muffled
		 * @returns {boolean} Whether the sound's effects changed
		 * @private
		 */
		_updatePositionalEffects(muffled) {
			let changed = false;

			if (this._positionalEffectMuffled !== muffled) {
				const {
					baseEffect,
					muffledEffect = { type: "lowpass", intensity: 5 }
				} = this.data.locationOptions ?? {};

				const previousEffect = this._positionalEffect;
				if (previousEffect) {
					previousEffect.disconnect();
					this.sound.effects.splice(this.sound.effects.indexOf(previousEffect), 1);
				}

				this._positionalEffect = (muffled ? this._createSoundEffect(muffledEffect) : undefined)
					?? this._createSoundEffect(baseEffect);
				if (this._positionalEffect) {
					this.sound.effects.push(this._positionalEffect);
				}

				this._positionalEffectMuffled = muffled;
				changed = !!(previousEffect || this._positionalEffect);
			}

			if (this.data.panSound && !this.panner) {
				this.panner = this.sound.context.createStereoPanner();
				this.sound.effects.push(this.panner);
				changed = true;
			}

			return changed;
		}

		/**
		 * @param {{type: string, intensity: number}|undefined} effectConfig
		 * @returns {AudioNode|undefined}
		 * @private
		 */
		_createSoundEffect(effectConfig) {
			const soundEffect = CONFIG.soundEffects[effectConfig?.type];
			return soundEffect ? new soundEffect.effectClass(this.sound.context, effectConfig) : undefined;
		}

		/**
		 * Merge a scene level id into the PointSoundSource init payload
		 * so Foundry's cross-level attenuation works. Honors `.onLevels()`.
		 *
		 * Called per frame for moving sounds via the update ticker, so
		 * the result is memoized on `(baseSourceData ref, elevation)`.
		 * The `.onLevels()` restriction Set is built once and resolves
		 * names against the scene the sound is playing in.
		 *
		 * @param {object} baseSourceData
		 * @param {{elevation?: number}|undefined} position
		 * @returns {object}
		 * @private
		 */
		_resolveLevelForSourceData(baseSourceData, position) {
			if (!CONSTANTS.IS_V14) return baseSourceData;
			if (baseSourceData?.level !== undefined) return baseSourceData;
			if (typeof canvas?.inferLevelFromElevation !== "function") return baseSourceData;
			const elevation = position?.elevation ?? 0;
			if (this._levelResolvedSourceData
				&& this._levelResolvedBase === baseSourceData
				&& this._levelResolvedElevation === elevation) {
				return this._levelResolvedSourceData;
			}
			if (this._levelRestrictionSet === undefined) {
				this._levelRestrictionSet = this._buildLevelRestrictionSet();
			}
			const level = canvas.inferLevelFromElevation(elevation, {
				levels: this._levelRestrictionSet || undefined
			});
			const resolved = level ? { ...baseSourceData, level: level.id } : baseSourceData;
			this._levelResolvedBase = baseSourceData;
			this._levelResolvedElevation = elevation;
			this._levelResolvedSourceData = resolved;
			return resolved;
		}

		/**
		 * Resolve `.onLevels()` entries (ids or names) to a Set of ids
		 * against the scene the sound is playing in. Returns null when
		 * no restriction is set, an empty Set when entries were given
		 * but none resolved (so Foundry sees no allowed levels).
		 *
		 * @returns {Set<string>|null}
		 * @private
		 */
		_buildLevelRestrictionSet() {
			const entries = this.data.levels;
			if (!entries?.length) return null;
			const sceneLevels = canvas?.scene?.levels;
			const ids = new Set();
			for (const entry of entries) {
				if (sceneLevels?.get(entry)) {
					ids.add(entry);
					continue;
				}
				const byName = sceneLevels?.getName?.(entry);
				if (byName) ids.add(byName.id);
			}
			return ids;
		}

		animate() {
			super.animate();
			canvas.app.ticker.add(this.update, this);

			if (this.data.moveTowards && this.creationTimeDelta <= this.movementDuration) {
				const sourcePos = this.sourcePosition;
				const targetPos = this.targetPosition;

				SequencerAnimationEngine.addAnimation(this.data._id, {
					target: this,
					propertyName: "position.x",
					from: sourcePos.x,
					to: targetPos.x,
					duration: this.movementDuration,
					ease: this.data.moveTowards.ease ?? "linear",
					delay: 0,
					absolute: true
				});

				SequencerAnimationEngine.addAnimation(this.data._id, {
					target: this,
					propertyName: "position.y",
					from: sourcePos.y,
					to: targetPos.y,
					duration: this.movementDuration,
					ease: this.data.moveTowards.ease ?? "linear",
					delay: 0,
					absolute: true
				});
			}
		}

		_stopPlayback() {
			canvas.app.ticker.remove(this.update, this);
			if (this.panner) {
				this.panner.disconnect();
			}
		}

		stop() {
			this._stopPlayback();
			super.stop();
		}

		destroy() {
			this._stopPlayback();
			super.destroy();
		}
	};

const persistent_sound_mixin = (base_class) =>
	class extends base_class {
		stop() {
			flagManager.removeFlags(this.context.uuid, {
				sounds: this.data
			});
			let extraEndDuration = this.data.extraEndDuration ?? 0;
			let endDuration = extraEndDuration + this.fadeOut();
			setTimeout(() => {
				SequenceManager.RunningSounds.delete(this.id);
				super.stop();
			}, endDuration);
		}

		fadeIn() {
			let fadeInDuration = Math.min(this.data.fadeIn.duration, this.totalDuration)
			if (this.creationTimeDelta <= fadeInDuration) {
				super.fadeIn();
			}
		}

		get startOffset() {
			let offset = (this.startTime ?? 0);
			if (this.creationTimeDelta > this.soundDuration && this.state === SOUND_STATES.STARTING) {
				offset += this.creationTimeDelta % this.duration;
			}
			return offset;
		}

		get loopDuration() {
			if (this.state === SOUND_STATES.STARTING) {
				return super.loopDuration -  this.startOffset;
			}
			return super.loopDuration;
		}

		get isLoopingSound() {
			return true;
		}
	}

export class SequencerSound {

	/**
	 * @property {string} id - Unique identifier for the sound.
	 */
	id;

	/**
	 * @property {Object} data - The data associated with the sound.
	 */
	data;

	/**
	 * @property {Object} twister - Mersenne Twister instance for random number generation.
	 */
	twister;

	/**
	 * @property {number} actualCreationTime - The actual creation time of the sound.
	 */
	actualCreationTime;

	/**
	 * @property {number} creationTimeDelta - The difference in time since the sound was created and when it started playing.
	 */
	creationTimeDelta;

	/**
	 * @property {number} state - The current state of the sound.
	 * Possible values are:
	 * - 0: STARTING - The sound is in the process of starting.
	 * - 1: PLAYING - The sound is currently playing.
	 * - 2: ENDING - The sound is in the process of ending.
	 * - 3: ENDED - The sound has finished playing.
	 */
	state;

	/**
	 * @property {Object|null} sound - The sound object instance.
	 */
	sound;

	/**
	 * @property {number|null} totalDuration - The total playback duration of the sound.
	 */
	totalDuration;

	/**
	 * @property {number|null} soundDuration - The duration of the actual sound file.
	 */
	soundDuration;

	/**
	 * @property {number|null} startTime - The start time of the sound in milliseconds.
	 */
	startTime;

	/**
	 * @property {number|null} endTime - The end time of the sound in milliseconds.
	 */
	endTime;

	/**
	 * @private
	 * @property {Object|null} #file - The file metadata associated with the sound.
	 */
	#file;

	/**
	 * @property {boolean} shouldPlaySound - Whether the sound should play based on user settings.
	 */
	shouldPlaySound;

	/**
	 * @property {Object|null} panner - Stereo panner node for sound effects.
	 */
	panner;

	/**
	 * @property {number} loops - Number of loops the sound is configured to play.
	 */
	loops;

	/**
	 * @property {number} loopDelay - Delay between loops in milliseconds.
	 */
	loopDelay;

	/**
	 * @property {number} currentLoop - The current loop count.
	 */
	currentLoop = 1;

	/**
	 * @property {Object|null} _sourcePosition - The source position of the sound on canvas.
	 */
	_sourcePosition;

	/**
	 * @property {Object|null} _targetPosition - The target position of the sound on canvas.
	 */
	_targetPosition;

	/**
	 * @property {Object|null} loopTimes - Information about the loop's start and end times.
	 */
	loopTimes;

	/**
	 * @property {Object|null} position - The current playback position of the sound.
	 */
	position;

	/**
	 * The resolve method for the promise of the sound finishing;
	 */
	#resolve;

	/**
	 * `[hookName, hookId]` pairs for the delete hooks of this sound's tied documents.
	 */
	#tiedDocumentHooks = [];

	constructor(data) {
		this.id = data._id
		this.data = data;
		this.twister = lib.createMersenneTwister(data.seed);
		this.actualCreationTime = (+new Date());
		this.creationTimeDelta = this.actualCreationTime - this.data.creationTimestamp;
		this.state = SOUND_STATES.STARTING;
		this.shouldPlaySound = game.settings.get("sequencer", "soundsEnabled") &&
			game.user.viewedScene === data.sceneId &&
			(!data?.users?.length || data?.users?.includes(game.userId));
		this.panner = null;
		this.totalLoops = this.data.loopOptions.loops ?? 0;
		this.delayBetweenLoops = this.data.loopOptions.loopDelay ?? 0;
		this.position = this.sourcePosition;
	}

	static make(data) {
		if (data.persist && data.source && !data.global) {
			return new SequencerPersistentPlacedSound(data);
		} else if (data.source && !data.global) {
			return new SequencerPlacedSound(data);
		} else if (data.persist) {
			return new SequencerPersistentGlobalSound(data);
		}
		return new SequencerGlobalSound(data);
	}

	get sourcePosition() {
		if (this.data.attachTo?.active) {
			if (!this.isSourceDestroyed) {
				let position = canvaslib.get_object_position(this.source, { ignoreMotion: this.data.ignoreSourceMotion });
				let offset = canvaslib.getOffsetFromData(this.data, { type: "source", twister: this.twister });
				let elevation = this.data.attachTo.bindElevation ? (position.elevation ?? 0) : 0;
				this._sourcePosition = {
					x: position.x - offset.x,
					y: position.y - offset.y,
					elevation: this._applyElevationOverride(elevation),
				};
			}
		} else if (!this._sourcePosition) {
			const fromData = this.data.source ? canvaslib.getPositionFromData(this.data, "source", this.twister) : false;
			if (fromData) {
				fromData.elevation = this._applyElevationOverride(fromData.elevation ?? 0);
			}
			this._sourcePosition = fromData;
		}
		return this._sourcePosition;
	}

	_applyElevationOverride(baseElevation) {
		const override = this.data.elevation;
		if (!override) return baseElevation;
		if (override.absolute) return override.elevation ?? 0;
		return baseElevation + (override.elevation ?? 0);
	}

	get targetPosition() {
		if (!this._targetPosition) {
			this._targetPosition = this.data.target ? canvaslib.getPositionFromData(this.data, "target", this.twister) : false;
		}
		return this._targetPosition;
	}

	_validateObject(inObject) {
		if (lib.is_UUID(inObject) || !canvaslib.is_object_canvas_data(inObject)) {
			inObject = lib.get_object_from_scene(inObject, this.data.sceneId);
			inObject = inObject?._object ?? inObject;
		}
		return inObject;
	}

	_getObjectByID(inIdentifier, specific = false, returnSource = false) {
		let source = inIdentifier;
		let offsetMap = this._nameOffsetMap?.[inIdentifier];
		if (offsetMap) {
			if (specific) {
				source = (returnSource
						? offsetMap?.sourceObj || offsetMap?.targetObj
						: offsetMap?.targetObj || offsetMap?.sourceObj
				) || source;
			} else {
				source = offsetMap?.targetObj || offsetMap?.sourceObj || source;
			}
		} else {
			source = this._validateObject(source);
		}
		return source;
	}

	/**
	 * Whether the source of this sound has been destroyed
	 *
	 * @returns {boolean}
	 */
	get isSourceDestroyed() {
		return (
			this.source && this.source?.destroyed && (!this.sourceDocument?.object || this.sourceDocument?.object?.destroyed || this.source.constructor.name === "Crosshairs")
		);
	}

	get source() {
		if (!this._source && this.data.source) {
			const getDifferentTarget = this.data.source === this.data.target;
			this._source = this._getObjectByID(this.data.source?.uuid ?? this.data.source, getDifferentTarget, true) ?? this.data.source;
			this._source = this._source?._object ?? this._source;
		}
		return this._source;
	}

	get sourceDocument() {
		return this.source?.document ?? this.source;
	}

	get target() {
		if (!this._target && this.data.target) {
			const getDifferentTarget = this.data.source === this.data.target;
			this._target = this._getObjectByID(this.data.target?.uuid ?? this.data.target, getDifferentTarget, false) ?? this.data.target;
			this._target = this._target?._object ?? this._target;
		}
		return this._target;
	}

	get targetDocument() {
		return this.target?.document ?? this.target;
	}

	get context() {
		return this.data.attachTo?.active && this.sourceDocument
			? this.sourceDocument
			: game.scenes.get(this.data.sceneId);
	}

	static checkShouldPlay(data) {
		return !data.local || data.creatorUserId === game.user.id;
	}

	static checkValid(data) {
		if (data.delete) {
			return false;
		}
		let sourceExists = true;
		let targetExists = true;
		if (data.source && lib.is_UUID(data.source)) {
			sourceExists = fromUuidSync(data.source);
		}
		if (data.target && lib.is_UUID(data.target)) {
			targetExists = fromUuidSync(data.target);
		}
		for (let tiedDocumentUuid of data?.tiedDocuments ?? []) {
			if (tiedDocumentUuid && lib.is_UUID(tiedDocumentUuid)) {
				let tiedDocumentExists = fromUuidSync(tiedDocumentUuid);
				if (!tiedDocumentExists) return false;
			}
		}
		if (
			data.source &&
			lib.is_UUID(data.source) &&
			data.target &&
			lib.is_UUID(data.target)
		) {
			const sourceScene = data.source.split(".")[1];
			const targetScene = data.target.split(".")[1];
			if (sourceScene !== targetScene || sourceScene !== data.sceneId)
				return false;
		}
		return sourceExists && targetExists;
	}

	get startOffset() {
		return (this.startTime ?? 0)
	}

	get isLoopingSound() {
		return this.loopTimes !== undefined || (this.totalLoops && this.currentLoop < this.totalLoops);
	}

	get looping() {
		return this.isLoopingSound && this.state === SOUND_STATES.PLAYING;
	}

	get playbackOptions() {
		let loopStart = (this.startTime ?? 0);
		let loopEnd = (this.endTime ?? 0);
		let offset = this.startOffset / 1000;
		lib.debug("SOUND DEBUG", [this, this.currentLoop, Object.keys(SOUND_STATES)[this.state]])
		if(this.loopTimes && this.isLoopingSound){
			if(this.state === SOUND_STATES.PLAYING){
				loopStart = this.loopTimes.loopStart;
				offset = this.loopTimes.loopStart;
			}
			if(this.state === SOUND_STATES.STARTING || this.state === SOUND_STATES.PLAYING){
				loopEnd = this.loopTimes.loopEnd;
			}
			if(this.state === SOUND_STATES.ENDING){
				loopStart = this.loopTimes.forcedEnd || this.loopTimes.loopEnd;
			}
		}
		return {
			offset,
			loop: this.looping,
			loopStart: loopStart / 1000,
			loopEnd: loopEnd / 1000,
			channel: this.data.channel || "interface",
			delay: 0
		};
	}

	async load() {
		if (!this.sound) {
			let placedOnCanvas = this.data.source && !this.data.global;
			let sound = new foundry.audio.Sound(this.getFile(), {
				context: placedOnCanvas ? game.audio.environment : game.audio.interface
			});
			await sound.load();
			this.sound = sound;
		}
		this.soundDuration = this.sound.duration * 1000;

		this.startTime = 0;
		this.endTime = this.soundDuration;

		if (this.data.time?.start) {
			if (this.data.time.start.isPerc) {
				this.startTime = this.data.time.start.value * this.soundDuration;
			} else {
				this.startTime = this.data.time.start.value;
			}
		}
		if (this.data.time?.end) {
			if (this.data.time.end.isPerc) {
				this.endTime = this.soundDuration - (this.soundDuration * this.data.time.end.value);
			} else {
				this.endTime = this.data.time.isRange
					? this.data.time.end.value
					: this.soundDuration - this.data.time.end.value;
			}
		}

		this.duration = this.data.duration === false
			? this.endTime - this.startTime
			: this.data.duration;

		this.totalDuration = this.duration;

		if (this.totalLoops && !this.data.duration) {
			this.totalDuration += this.delayBetweenLoops;
			this.totalDuration *= this.totalLoops + 1;
		}

		if (
			this.file?.markers &&
			this.startTime === 0 &&
			this.endTime === this.duration
		) {
			this.loopTimes = {
				loopStart: this.file.markers.loop.start,
				loopEnd: this.file.markers.loop.end,
				forcedEnd: this.file.markers.forcedEnd,
			};
		}

		this.sound.data = this.data;
		this.sound.sound_id = this.data._id;
		this.sound.loop = this.totalDuration > this.soundDuration && !(this.totalLoops && this.delayBetweenLoops);
		this.sound.volume_multiplier = 1.0;
		this.sound.volume = this.data.volume * this.sound.volume_multiplier;
	}

	get volume_property() {
		return "volume";
	}

	get file() {
		if (this.#file){
			return this.#file;
		}
		let file;

		if (this.data.customRange) {
			const template = this.data.template
				? [this.data.template.gridSize, this.data.template.startPoint, this.data.template.endPoint]
				: [100, 0, 0];
			file = SequencerFileBase.make(
				this.data.file,
				"temporary.range.file",
				{ template },
			);
		} else if (Sequencer.Database.entryExists(this.data.file)) {
			file = Sequencer.Database.getEntry(this.data.file).clone();
		} else {
			file = SequencerFileBase.make(this.data.file);
		}

		if (lib.is_real_number(this.data.forcedIndex)) {
			file.fileIndex = this.data.forcedIndex;
		}
		this.#file = file;
		return file;
	}

	getFile() {
		if (this.file.rangeFind && this.source && this.target){
			let distance = (new foundry.canvas.geometry.Ray(this.sourcePosition, this.targetPosition)).distance;
			return this.file.getFileForDistance(distance);
		}
		return this.file.getFile();
	}

	async playSound(){
		throw new Error("NotImplementedError: playSound() must be implemented by a subclass of SequencerSound.");
	}

	startPlay() {
		let { promise, resolve } = Promise.withResolvers();
		this.#resolve = resolve;
		this.#addTiedDocumentHooks();
		promise.then(() => this.#removeTiedDocumentHooks());
		this.play();
		return promise;
	}

	#addTiedDocumentHooks() {
		for (const tiedDocumentUuid of this.data.tiedDocuments ?? []) {
			const tiedDocument = fromUuidSync(tiedDocumentUuid);
			if (!tiedDocument) continue;
			const hookName = "delete" + tiedDocument.documentName;
			const hookId = Hooks.on(hookName, (doc) => {
				if (doc.uuid !== tiedDocumentUuid) return;
				SequencerSoundManager.tiedDocumentDeleted(tiedDocumentUuid);
			});
			this.#tiedDocumentHooks.push([hookName, hookId]);
		}
	}

	#removeTiedDocumentHooks() {
		for (const [hookName, hookId] of this.#tiedDocumentHooks) {
			Hooks.off(hookName, hookId);
		}
		this.#tiedDocumentHooks = [];
	}

	async play() {

		if (this.state === SOUND_STATES.ENDED){
			return;
		}

		if (!this.shouldPlaySound) {
			this.state = SOUND_STATES.ENDED;
			this.#resolve();
			return;
		}

		if (this.totalLoops && this.currentLoop > this.totalLoops) {
			return this.stop();
		}

		if(this.currentLoop === this.totalLoops){
			this.state = SOUND_STATES.ENDING;
		}

		if (game.audio.locked) {
			setTimeout(() => this.play(), 100);
			return;
		}

		await this.sound.stop();
		await this.playSound();

		if (!this.sound.gain) {
			setTimeout(() => this.play(), 100);
			return;
		}

		if (this.state === SOUND_STATES.STARTING) {
			this.animate();
		}

		if(this.isLoopingSound) {
			if(this.totalLoops) {
				this.currentLoop += 1;
			}
			setTimeout(this.play.bind(this), this.loopDuration);
		}else{
			setTimeout(() => {
				this.stop();
			}, this.duration);
		}

		if(this.state === SOUND_STATES.STARTING){
			this.state = SOUND_STATES.PLAYING;
		}
	}

	get loopDuration() {
		let duration = this.duration;
		if (this.loopTimes){
			if(this.state === SOUND_STATES.STARTING){
				duration = this.loopTimes.loopEnd;
			} else if (this.state === SOUND_STATES.PLAYING) {
				duration = this.loopTimes.loopEnd - this.loopTimes.loopStart;
			} else if(this.state === SOUND_STATES.ENDING){
				duration = this.soundDuration - this.loopTimes.loopEnd;
			}
		}
		return duration;
	}

	animate() {
		if (!this.shouldPlaySound) return;

		if (this.data.fadeIn) {
			this.fadeIn();
		}

		if (this.data.fadeOut) {
			this.fadeOut();
		}
	}

	stop() {
		if(this.loopTimes && this.state !== SOUND_STATES.ENDED){
			this.state = SOUND_STATES.ENDING;

			let currentTime = this.sound.currentTime * 1000;

			let lastLoopWaitDuration = currentTime > this.loopTimes.loopStart
				? this.loopTimes.loopEnd - currentTime
				: this.loopTimes.loopStart - currentTime;

			if(this.loopTimes.forcedEnd) {
				this.play();
			}else{
				setTimeout(() => {
					this.play();
				}, lastLoopWaitDuration);
			}
			let stopWaitDuration = this.loopTimes.forcedEnd
				? this.duration - this.loopTimes.forcedEnd
				: lastLoopWaitDuration + (this.duration - this.loopTimes.loopEnd);
			return setTimeout(() => {
				this.state = SOUND_STATES.ENDED;
				this.sound.stop();
				this.#resolve();
			}, stopWaitDuration);
		}
		this.state = SOUND_STATES.ENDED;
		this.sound.stop();
		this.#resolve();
	}

	destroy() {
		SequencerAnimationEngine.endAnimations(this.id);
		this.state = SOUND_STATES.ENDED;
		this.sound.stop();
		this.#resolve();
	}

	fadeIn() {
		this.sound.volume = 0.0;
		SequencerAnimationEngine.addAnimation(this.data._id, {
			target: this.sound,
			propertyName: this.volume_property,
			from: 0.0,
			to: 1.0,
			duration: Math.min(this.data.fadeIn.duration, this.duration),
			ease: this.data.fadeIn.ease,
			delay: Math.min(this.data.fadeIn.delay, this.duration),
			absolute: true
		});
	}

	fadeOut(immediate = false) {
		if (!this.data.fadeOut) return 0;

		let duration = Math.min(this.data.fadeOut.duration, this.duration);
		let delay = lib.is_real_number(immediate)
			? Math.max(immediate - this.data.fadeOut.duration + this.data.fadeOut.delay, 0)
			: Math.max(this.totalDuration - this.data.fadeOut.duration + this.data.fadeOut.delay, 0);

		SequencerAnimationEngine.addAnimation(this.data._id, {
			target: this.sound,
			propertyName: this.volume_property,
			from: 1.0,
			to: 0.0,
			duration,
			ease: this.data.fadeOut.ease,
			delay,
			absolute: true
		});

		return duration + delay;
	}

	addFlags() {
		let uuid = this.context?.uuid;
		if (uuid) {
			flagManager.addFlags(uuid, { sounds: this.data });
		}
	}
}

class SequencerGlobalSound extends global_sound_mixin(SequencerSound) {}
class SequencerPersistentGlobalSound extends global_sound_mixin(persistent_sound_mixin(SequencerSound)) {}
class SequencerPlacedSound extends placed_sound_mixin(SequencerSound) {}
class SequencerPersistentPlacedSound extends placed_sound_mixin(persistent_sound_mixin(SequencerSound)) {}
