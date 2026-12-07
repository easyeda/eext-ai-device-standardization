(function (root, factory) {
	const api = factory();
	if (typeof module === 'object' && module.exports)
		module.exports = api;
	else
		root.BomCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
	function escapeHtml(value) {
		return String(value ?? '')
			.replaceAll('&', '&amp;')
			.replaceAll('<', '&lt;')
			.replaceAll('>', '&gt;')
			.replaceAll('"', '&quot;')
			.replaceAll('\'', '&#39;');
	}

	function escapeAttr(value) {
		return escapeHtml(value).replaceAll('`', '&#96;');
	}

	function sanitizeImageUrl(value) {
		const url = String(value || '').trim();
		return /^(?:data:image\/(?:png|jpeg|gif|webp);base64,|blob:|https?:\/\/)/i.test(url) ? url : '';
	}

	function makeInstanceKey(documentUuid, primitiveId) {
		return `${documentUuid || 'unknown'}::${primitiveId || 'unknown'}`;
	}

	function stableHash(value) {
		let hash = 2166136261;
		for (const char of String(value || '')) {
			hash ^= char.codePointAt(0);
			hash = Math.imul(hash, 16777619);
		}
		return (hash >>> 0).toString(36);
	}

	function createSearchQueue(concurrency) {
		const requests = new Map();
		const waiting = [];
		let active = 0;

		async function startNext() {
			if (active >= concurrency || !waiting.length)
				return;
			const { search, resolve, reject } = waiting.shift();
			active++;
			try {
				resolve(await search());
			}
			catch (error) {
				reject(error);
			}
			finally {
				active--;
				void startNext();
			}
		}

		return (key, search) => {
			if (requests.has(key))
				return requests.get(key);
			const request = new Promise((resolve, reject) => {
				waiting.push({ search, resolve, reject });
			});
			requests.set(key, request);
			void startNext();
			return request;
		};
	}

	class LruCache {
		constructor(limit = 100) {
			this.limit = Math.max(1, limit);
			this.map = new Map();
		}

		get(key) {
			if (!this.map.has(key))
				return undefined;
			const value = this.map.get(key);
			this.map.delete(key);
			this.map.set(key, value);
			return value;
		}

		has(key) {
			return this.map.has(key);
		}

		set(key, value) {
			if (this.map.has(key))
				this.map.delete(key);
			this.map.set(key, value);
			while (this.map.size > this.limit)
				this.map.delete(this.map.keys().next().value);
			return value;
		}

		delete(key) {
			return this.map.delete(key);
		}

		clear() {
			this.map.clear();
		}

		keys() {
			return this.map.keys();
		}
	}

	function hasVisiblePixels(pixels) {
		let first = -1;
		for (let i = 0; i < pixels.length; i += 4) {
			const alpha = pixels[i + 3];
			const color = alpha ? ((pixels[i] * 256 + pixels[i + 1]) * 256 + pixels[i + 2]) * 256 + alpha : 0;
			if (first < 0)
				first = color;
			else if (color !== first)
				return true;
		}
		return false;
	}

	function sortJsonKeys(_key, value) {
		if (value && typeof value === 'object' && !Array.isArray(value))
			return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
		return value;
	}

	// Compare the footprint records from the EDA source without drawing a preview.
	function readFootprintPreviewSource(source) {
		if (typeof source !== 'string')
			return null;
		let isFootprint = false;
		let reference = null;
		const records = [];
		try {
			for (const line of source.split(/\r?\n/)) {
				const row = line.trim();
				if (!row)
					continue;
				const separator = row.indexOf('||');
				if (separator < 0)
					return null;
				const { type, id } = JSON.parse(row.slice(0, separator));
				const data = JSON.parse(row.slice(separator + 2).replace(/\|$/, ''));
				if (!type || !data || typeof data !== 'object')
					return null;
				if (type === 'DOCHEAD') {
					isFootprint ||= data.docType === 'FOOTPRINT';
					continue;
				}
				if (type === 'META') {
					const ids = typeof data.source === 'string' && data.source.split('|');
					if (ids?.length === 2 && ids.every(value => /^(?:[\da-f]{16}|[\da-f]{32}|[\da-f]{64})$/i.test(value)))
						reference = { footprintUuid: ids[0], libraryUuid: ids[1] };
					continue;
				}
				// The library export also includes view defaults and the unnamed net.
				if (type === 'PRIMITIVE' || (type === 'NET' && id === '["NET",""]'))
					continue;
				records.push(JSON.stringify([type, id, data], sortJsonKeys));
			}
		}
		catch {
			return null;
		}
		return isFootprint && records.length ? { reference, signature: records.sort().join('\n') } : null;
	}

	return { escapeHtml, escapeAttr, sanitizeImageUrl, makeInstanceKey, stableHash, createSearchQueue, LruCache, hasVisiblePixels, readFootprintPreviewSource };
});
