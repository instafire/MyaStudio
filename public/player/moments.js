// Optional discoveries share no branching state with the story engine.
(function () {
    'use strict';
    const typeNames = { note: 'Story note', collect: 'Collectible', clip: 'Bonus video' };
    const paths = {
        note: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.6"/>',
        collect: '<path d="m12 2 3.1 6.4 7 .9-5 5 1.1 7-6.2-3.4-6.2 3.4 1.1-7-5-5 7-.9z"/>',
        clip: '<path d="m8 5 11 7-11 7Z" fill="currentColor"/>',
        book: '<path d="M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4Z"/>',
        resume: '<path d="m7 4 13 8-13 8Z" fill="currentColor"/>'
    };
    const icon = type => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round">' + paths[type] + '</svg>';

    window.MyaMoments = function ({ h, root, topActions, engine, prefs, hold, emit, read, save, preview }) {
        const reachable = window.MyaStory.reachableScenes(engine.story);
        const items = engine.story.scenes.filter(s => preview || reachable.has(s.id)).flatMap(scene =>
            scene.moments.map(m => ({ ...m, key: JSON.stringify([scene.id, m.id]), sceneId: scene.id })));
        if (!items.length) return null;
        const previous = read();
        const found = new Set(Array.isArray(previous) ? previous : []);
        const known = () => items.filter(m => found.has(m.key));
        const clues = items.filter(m => m.type === 'collect');
        const pins = h('div', { class: 'mp-moments', hidden: true });
        const journal = h('button', { class: 'mp-icon-btn mp-glass mp-journal', type: 'button',
            title: 'Discoveries (J)', 'aria-label': 'Discoveries', html: icon('book'), hidden: true, on: { click: () => open() } });
        const modal = h('div', { class: 'mp-moment-overlay', hidden: true, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'mp-discovery-heading' });
        topActions.prepend(journal);
        root.append(pins, modal);
        const live = new Map();
        let resume = null, origin = null, video = null, music = null, scene = null, locked = true, showPins = true;

        function fit() {
            if (!video?.videoWidth) return;
            const width = root.clientWidth, height = root.clientHeight;
            const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
            const w = video.videoWidth * scale, h = video.videoHeight * scale;
            // Read the final alignment, even mid-transition when rotating a phone.
            const alignment = getComputedStyle(video).getPropertyValue('--mp-film-y') || '50%';
            const top = (height - h) * parseFloat(alignment) / 100;
            // Use the letterbox when there is room for the text outside the shot.
            const below = height - top - h;
            modal.classList.toggle('is-below', below >= 210 && width < height);
            modal.style.setProperty('--film-bottom', (top + h) + 'px');
            Object.assign(pins.style, {
                width: w + 'px', height: h + 'px',
                left: (width - w) / 2 + 'px',
                top: top + 'px'
            });
        }
        function allowScroll() {
            const content = modal.querySelector('.mp-discovery-content');
            if (content) content.tabIndex = content.scrollHeight > content.clientHeight ? 0 : -1;
        }
        const observer = new ResizeObserver(() => { fit(); allowScroll(); });
        observer.observe(root);

        function update() {
            const time = video?.currentTime ?? 0;
            const blocked = locked || !!resume || !scene;
            if (journal.hidden !== blocked) journal.hidden = blocked;
            if (pins.hidden !== (blocked || !showPins)) pins.hidden = blocked || !showPins;
            if (blocked) return;
            for (const item of scene) {
                let node = live.get(item);
                if (time < item.start || time >= item.end) {
                    if (node) { node.remove(); live.delete(item); }
                    continue;
                }
                if (!node) {
                    node = h('button', { type: 'button', class: 'mp-discovery-pin', 'data-kind': item.type,
                        'aria-label': typeNames[item.type] + ' — ' + item.title,
                        on: { click: () => open(item) } }, [
                        h('span', { html: icon(item.type) }), h('strong', { text: item.title, class: item.label ? 'is-visible' : '' })
                    ]);
                    live.set(item, node);
                    pins.append(node);
                }
                const { x, y } = window.MyaStory.momentPosition(item, time);
                node.style.left = x + '%';
                node.style.top = y + '%';
                node.classList.toggle('is-found', found.has(item.key));
                node.classList.toggle('is-right', x > 50);
            }
        }

        function releaseMedia() {
            const player = modal.querySelector('video');
            if (player) { player.pause(); player.removeAttribute('src'); player.load(); }
            if (music) { music.pause(); music.removeAttribute('src'); music = null; }
        }

        function close(restore = true) {
            if (!resume) return;
            releaseMedia();
            const done = resume;
            resume = null;
            modal.hidden = true;
            modal.replaceChildren();
            root.classList.remove('mp-reading');
            if (restore) {
                update();
                if (origin?.isConnected && origin.getClientRects().length) origin.focus({ preventScroll: true });
                else if (!journal.hidden) journal.focus({ preventScroll: true });
                done();
            }
        }

        function bonus(media) {
            const player = h('video', { controls: true, playsinline: true, poster: media.poster, src: media.src });
            player.volume = prefs.volume;
            player.muted = prefs.muted || media.muted;
            if (media.subtitles) player.append(h('track', { kind: 'subtitles', label: 'Captions', srclang: 'en', src: media.subtitles, default: prefs.captions }));
            if (media.music) {
                music = h('audio', { loop: true, src: media.music });
                const sync = () => {
                    if (!music || !player.isConnected) return;
                    music.volume = Math.min(1, player.volume * media.musicVolume);
                    music.muted = media.muted ? prefs.muted : player.muted;
                    if (player.paused) music.pause();
                    else {
                        if (music.duration) music.currentTime = player.currentTime % music.duration;
                        music.play().catch(() => {});
                    }
                };
                for (const event of ['play', 'pause', 'seeked', 'volumechange']) player.addEventListener(event, sync);
            }
            player.addEventListener('loadedmetadata', allowScroll, { once: true });
            player.addEventListener('error', () => {
                if (!player.isConnected) return;
                music?.pause();
                player.replaceWith(h('p', { text: 'This bonus video could not play. You can return to the movie.' }));
            }, { once: true });
            return player;
        }

        function open(item) {
            if (!resume) {
                origin = document.activeElement;
                resume = hold();
                update();
                root.classList.add('mp-reading');
            }
            releaseMedia();
            const kind = item?.type || 'book';
            const panel = h('div', { class: 'mp-discovery-panel' });
            const content = h('div', { class: 'mp-discovery-content' });
            modal.dataset.kind = kind;
            const marker = live.has(item) && !locked ? window.MyaStory.momentPosition(item, video.currentTime) : null;
            modal.classList.toggle('is-left', marker?.x > 50);
            modal.classList.toggle('is-low', marker?.y < 40);
            if (item && !found.has(item.key)) {
                found.add(item.key);
                save(Array.from(found));
                emit('discovery', { sceneId: item.sceneId, momentId: item.id, kind: item.type });
            }
            const count = clues.length ? clues.filter(m => found.has(m.key)).length + ' of ' + clues.length + ' collected' : known().length + ' of ' + items.length + ' opened';
            const eyebrow = kind === 'collect' || !item ? count : typeNames[kind];
            content.append(h('div', { class: 'mp-discovery-head' }, [
                h('span', { html: icon(kind) }), h('span', { text: eyebrow })
            ]));
            content.append(h('h2', { id: 'mp-discovery-heading', text: item ? item.title : 'Discoveries' }));
            if (item) {
                if (item.media?.src) content.append(bonus(item.media));
                if (item.body) content.append(h('p', { text: item.body }));
            } else {
                if (!locked) {
                    const toggle = h('input', { type: 'checkbox', checked: showPins,
                        on: { change: () => { showPins = toggle.checked; } } });
                    content.append(h('label', { class: 'mp-pin-switch' }, [toggle, 'Show markers on the picture']));
                }
                const list = new Set([...(locked ? [] : live.keys()), ...known()]);
                if (!list.size) content.append(h('p', { text: 'Look for small markers in the film. Open one to save it here.' }));
                for (const m of list) {
                    content.append(h('button', { class: 'mp-discovery-row', type: 'button', on: { click: () => open(m) } }, [
                        h('span', { html: icon(m.type) }), h('b', { text: m.title }), h('small', { text: !locked && live.has(m) ? 'On screen' : typeNames[m.type] })
                    ]));
                }
            }
            const action = (symbol, text, click) => h('button', { type: 'button', on: { click } }, [
                h('span', { html: icon(symbol) }), text
            ]);
            const back = action('resume', 'Back to movie', () => close());
            const actions = h('div', { class: 'mp-discovery-actions' }, [back]);
            if (item) actions.append(action('book', 'All discoveries', () => open()));
            panel.append(content, actions);
            modal.replaceChildren(panel);
            modal.hidden = false;
            allowScroll();
            back.focus({ preventScroll: true });
            modal.querySelector('video')?.play().catch(() => {});
        }

        modal.addEventListener('click', event => { if (event.target === modal) close(); });
        return {
            get opened() { return !!resume; },
            setScene(next, player) {
                pins.replaceChildren();
                live.clear();
                scene = items.filter(m => m.sceneId === next.id);
                video = player;
                fit();
                update();
            },
            block(value) {
                if (locked && !value) fit();
                locked = value;
                update();
            },
            endButton() {
                return h('button', { class: 'mp-btn mp-btn-ghost', text: 'Discoveries · ' + known().length, type: 'button', on: { click: () => open() } });
            },
            key(event) {
                if (!resume) {
                    if (!locked && event.key.toLowerCase() === 'j') { event.preventDefault(); open(); return true; }
                    return false;
                }
                if (event.key === 'Escape') { event.preventDefault(); close(); }
                if (event.key === 'Tab') {
                    const fields = modal.querySelectorAll('button,video,input,[tabindex="0"]');
                    const first = fields[0], last = fields[fields.length - 1];
                    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
                    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
                }
                return true;
            },
            update, close,
            destroy() { close(false); observer.disconnect(); }
        };
    };
})();
