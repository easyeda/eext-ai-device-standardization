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

	return { escapeHtml, escapeAttr, sanitizeImageUrl, makeInstanceKey, stableHash, LruCache };
});
