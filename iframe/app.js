/* eslint-disable no-template-curly-in-string */
/**
 * AI器件标准化 - iframe 业务逻辑
 *
 * 运行于 EasyEDA Pro iframe 环境中，可直接调用 eda API。
 * 数据来源：主进程存入 sys_Storage 的原理图器件数据，或用户上传的 BOM 文件。
 */
/* global BomCore, eda, JSZip */
(function () {
	// 提前定义，防止 onclick 在 init() 完成前触发时报错
	window.__app = window.__app || {};
	const PLUGIN_TAG = '[BomSmartMatch]';
	const { escapeHtml, escapeAttr, sanitizeImageUrl, makeInstanceKey, stableHash, createSearchQueue, LruCache, hasVisiblePixels, readFootprintPreviewSource } = BomCore;

	// ============ 状态管理 ============
	let bomData = []; // 分组后的 BOM 数据
	let matchResults = {}; // 匹配结果缓存 { groupKey: { bestMatch, candidates, matchScore } }
	let bindStatus = {}; // 绑定状态 { designator: { bound, deviceInfo } }
	let schematicDevices = new Map(); // 图页实例键 → 原理图器件预览数据
	let currentDetailKey = ''; // 当前详情面板展示的分组 key
	let selectedCandidateIdx = {}; // { groupKey: number } 当前选中的候选索引
	const selectedDesignators = new Set();
	let bomColumns = []; // BOM 原始列名

	let matchColumns = []; // 匹配依据列（多选）
	const matchTarget = 'device'; // 匹配目标：'device'=器件库, 'symbol'=符号库, 'footprint'=封装库
	let libraryList = []; // 库列表 [{name, uuid}]
	let specialLibraries = []; // 特殊库 [{name, uuid}]（收藏/个人/工程/系统）
	let selectedLibraryUuid = ''; // 选中的库 UUID（空=全部库）
	const expandedDesignatorSets = new Set();
	const designatorToPrimitiveId = {}; // 实例键 → primitiveId 映射（用于绑定）
	const primitiveIdToDocumentUuid = {}; // primitiveId → 原理图图页 UUID
	const searchCache = new LruCache(200);
	let focusedGroupKey = '';
	let suppressSchematicSelectionSync = false;
	let schematicSelectionSyncTimer = null;
	let libraryListPromise = null;
	let librariesLoaded = false;
	let currentEditingKey = ''; // 当前编辑的分组 key
	const aiSettings = { enabled: false, apiUrl: '', apiKey: '', model: 'gpt-4o-mini', batchSend: false, contextSize: 128 }; // AI 设置（contextSize 单位: K tokens）
	// 绑定选项（三个复选框）
	let bindOptions = {
		keepDesignatorId: true, // 保留位号和唯一ID
		keepSymbol: true, // 保留当前符号
		keepFootprint: false, // 保留当前封装
	};
	// 绑定检测逻辑：'fp'=检查EasyEDA封装, 'lcsc'=检查LCSC, 'fp_or_lcsc'=封装或LCSC, 'any'=有器件即可
	let bindDetectMode = 'fp_or_lcsc';
	let fallbackFootprintEnabled = false; // 匹配不到器件时降级匹配封装
	let footprintColumn = ''; // 封装列（从 bomColumns 中选择）

	// ============ 主题管理 ============
	let themePreference = 'auto'; // 'auto' | 'dark' | 'light'
	let lastSystemTheme = 'light';

	// ============ 表格列配置 ============
	const tableColumns = [
		{ key: 'checkbox', label: '', visible: true, fixed: true, width: 55, sortable: false },
		{ key: 'designator', label: '位号', visible: true, fixed: false, width: 150, sortable: true },
		{ key: 'mpn', label: '型号', visible: true, fixed: false, width: 180, sortable: true },
		{ key: 'qty', label: '数量', visible: true, fixed: false, width: 60, sortable: true },
		{ key: 'footprint', label: '封装', visible: true, fixed: false, width: 140, sortable: true },
		{ key: 'matchResult', label: '匹配结果', visible: true, fixed: false, width: 200, sortable: false },
		{ key: 'matchScore', label: '匹配度', visible: true, fixed: false, width: 100, sortable: true },
		{ key: 'bindStatus', label: '绑定', visible: true, fixed: false, width: 80, sortable: true },
		{ key: 'boundPackage', label: '绑定封装', visible: true, fixed: false, width: 130, sortable: true },
		{ key: 'boundSymbol', label: '绑定符号', visible: true, fixed: false, width: 130, sortable: true },
		{ key: 'actions', label: '操作', visible: true, fixed: true, width: 200, sortable: false },
	];
	const sortState = { key: '', direction: '' }; // direction: 'asc' | 'desc' | ''
	let columnResizeState = { active: false, colKey: '', startX: 0, startWidth: 0 };
	let columnConfigSave = Promise.resolve();

	// ============ DOM 引用 ============
	const $ = s => document.querySelector(s);
	let modeCards, toolbar, tableContainer, tableBody, emptyState;
	let detailPanel, panelEmpty, panelContent;
	let searchInput, btnBatchBind, btnExport;
	let toastContainer, modalContainer, tableWrapper, statusText;

	// ============ 工具函数 ============

	function show(el) {
		if (el)
			el.classList.remove('hidden');
	}
	function hide(el) {
		if (el)
			el.classList.add('hidden');
	}

	function withTimeout(promise, timeoutMs, label) {
		let timer;
		return Promise.race([
			promise,
			new Promise((resolve, reject) => {
				timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
			}),
		]).finally(() => clearTimeout(timer));
	}

	/** i18n 辅助函数：包装 eda.sys_I18n.text()，并手动替换 ${1} ${2} 等占位符 */
	function i18n(tag, ...args) {
		try {
			// eda.sys_I18n.text(tag, namespace?, language?, ...args)
			// 必须显式传 undefined 给 namespace/language，否则 args 会被误认为 namespace
			let result = eda.sys_I18n.text(tag, undefined, undefined, ...args) || tag;
			// 手动替换 ${1} ${2} ... 占位符（兜底：eda.sys_I18n.text 可能不替换）
			if (args.length) {
				for (let i = 0; i < args.length; i++) {
					result = result.replace(new RegExp(`\\$\\{${i + 1}\\}`, 'g'), args[i]);
				}
			}
			return result;
		}
		catch {
			let result = tag;
			if (args.length) {
				for (let i = 0; i < args.length; i++) {
					result = result.replace(new RegExp(`\\$\\{${i + 1}\\}`, 'g'), args[i]);
				}
			}
			return result;
		}
	}

	/** 将 HTML 中 data-i18n / data-i18n-placeholder 属性的元素翻译为当前语言 */
	function applyI18n() {
		document.querySelectorAll('[data-i18n]').forEach((el) => {
			const key = el.getAttribute('data-i18n');
			if (key) {
				const translated = i18n(key);
				// 保留 emoji 前缀（如 🗑、📥、🔄 等）
				const original = el.textContent;
				const emojiMatch = original.match(/^(\p{Extended_Pictographic}️?\s*)/u);
				if (emojiMatch) {
					el.textContent = emojiMatch[1] + translated;
				}
				else {
					el.textContent = translated;
				}
			}
		});
		document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
			const key = el.getAttribute('data-i18n-placeholder');
			if (key) {
				const translated = i18n(key);
				const original = el.getAttribute('placeholder') || '';
				const emojiMatch = original.match(/^(\p{Extended_Pictographic}️?\s*)/u);
				if (emojiMatch) {
					el.setAttribute('placeholder', emojiMatch[1] + translated);
				}
				else {
					el.setAttribute('placeholder', translated);
				}
			}
		});
		// 翻译 <title>
		const titleEl = document.querySelector('title[data-i18n]');
		if (titleEl) {
			document.title = i18n(titleEl.getAttribute('data-i18n'));
		}
	}

	// ============ 主题管理 ============

	/** 初始化主题：加载偏好、获取系统主题、启动轮询 */
	async function initTheme() {
		try {
			const saved = await eda.sys_Storage.getExtensionUserConfig('themePreference');
			if (saved)
				themePreference = saved;
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'Failed to load theme preference:', err);
		}
		try {
			lastSystemTheme = await eda.sys_Window.getCurrentTheme();
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'Failed to get system theme:', err);
		}
		applyTheme();
		// 轮询系统主题（仅 auto 模式）
		try {
			eda.sys_Timer.setIntervalTimer('theme-poll', 3000, async () => {
				if (themePreference !== 'auto')
					return;
				try {
					const t = await eda.sys_Window.getCurrentTheme();
					if (t !== lastSystemTheme) {
						lastSystemTheme = t;
						applyTheme();
					}
				}
				catch (err) {
					console.warn(PLUGIN_TAG, 'Theme poll failed:', err);
				}
			});
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'Failed to start theme poll timer:', err);
		}
	}

	/** 应用主题到 DOM */
	function applyTheme() {
		const theme = themePreference === 'auto' ? lastSystemTheme : themePreference;
		document.documentElement.dataset.theme = theme;
		const btn = document.getElementById('btnTheme');
		if (btn)
			btn.textContent = theme === 'dark' ? '☀️' : '🌙';
	}

	/** 切换主题偏好 */
	// eslint-disable-next-line no-unused-vars, unused-imports/no-unused-vars
	async function toggleTheme() {
		if (themePreference === 'auto') {
			// 当前跟随系统 → 手动切到相反主题
			themePreference = lastSystemTheme === 'dark' ? 'light' : 'dark';
		}
		else {
			// 当前手动 → 恢复跟随系统
			themePreference = 'auto';
			try {
				lastSystemTheme = await eda.sys_Window.getCurrentTheme();
			}
			catch (err) {
				console.warn(PLUGIN_TAG, 'Failed to get system theme on toggle:', err);
			}
		}
		try {
			await eda.sys_Storage.setExtensionUserConfig('themePreference', themePreference);
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'Failed to save theme preference:', err);
		}
		applyTheme();
	}

	// ============ 表格列配置 ============

	/** 加载列配置 */
	async function loadColumnConfig() {
		try {
			const saved = await eda.sys_Storage.getExtensionUserConfig('tableColumnConfig');
			if (saved) {
				const parsed = JSON.parse(saved);
				if (Array.isArray(parsed)) {
					// 恢复自定义列
					const savedCustom = parsed.filter(c => c.key.startsWith('custom_'));
					for (const sc of savedCustom) {
						if (!tableColumns.find(c => c.key === sc.key)) {
							// 在 actions 列之前插入
							const actionsIdx = tableColumns.findIndex(c => c.key === 'actions');
							tableColumns.splice(actionsIdx, 0, {
								key: sc.key,
								label: sc.label,
								visible: sc.visible !== undefined ? sc.visible : true,
								fixed: false,
								width: sc.width || 120,
								sortable: true,
							});
						}
					}

					// 恢复列顺序和配置
					const reordered = [];
					for (const savedCol of parsed) {
						const col = tableColumns.find(c => c.key === savedCol.key);
						if (col) {
							col.visible = savedCol.visible !== undefined ? savedCol.visible : col.visible;
							col.width = savedCol.width || col.width;
							reordered.push(col);
						}
					}
					// 添加新列（不在保存配置中的）
					for (const col of tableColumns) {
						if (!reordered.find(c => c.key === col.key)) {
							reordered.push(col);
						}
					}
					tableColumns.length = 0;
					tableColumns.push(...reordered);
				}
			}
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'Failed to load column config:', err);
		}
	}

	/** 保存列配置 */
	function saveColumnConfig() {
		const config = JSON.stringify(tableColumns);
		columnConfigSave = columnConfigSave
			.then(() => eda.sys_Storage.setExtensionUserConfig('tableColumnConfig', config))
			.catch(err => console.warn(PLUGIN_TAG, 'Failed to save column config:', err));
		return columnConfigSave;
	}

	/** 动态渲染表头 */
	function renderTableHead() {
		const thead = document.getElementById('tableHead');
		if (!thead)
			return;
		const visibleCols = tableColumns.filter(c => c.visible);
		let html = '<tr>';
		for (const col of visibleCols) {
			const style = `width:${col.width}px;min-width:${col.width}px;`;
			const sortClass = sortState.key === col.key ? ' sort-active' : '';
			if (col.key === 'checkbox') {
				html += `<th style="${style}"><input type="checkbox" id="selectAllCheckbox" title="${i18n('全选')}" onchange="window.__app.toggleSelectAll()"></th>`;
			}
			else {
				const sortIndicator = col.sortable ? `<span class="sort-indicator">${sortState.key === col.key ? (sortState.direction === 'asc' ? '▲' : '▼') : '▲'}</span>` : '';
				const key = escapeAttr(col.key);
				const onclick = col.sortable ? 'onclick="window.__app.toggleColumnSort(this.dataset.col)"' : '';
				const resizeHandle = !col.fixed ? `<span class="col-resize-handle" data-col="${key}"></span>` : '';
				const draggable = !col.fixed ? 'draggable="true"' : '';
				const dragEvents = !col.fixed ? 'ondragstart="window.__app.onColumnDragStart(event,this.dataset.col)" ondragover="window.__app.onColumnDragOver(event)" ondragenter="window.__app.onColumnDragEnter(event,this.dataset.col)" ondragleave="window.__app.onColumnDragLeave(event)" ondrop="window.__app.onColumnDrop(event,this.dataset.col)" ondragend="window.__app.onColumnDragEnd(event)"' : '';
				html += `<th style="${style}" class="${sortClass}" ${onclick} ${draggable} ${dragEvents} data-col="${key}" data-i18n="${escapeAttr(col.label)}">${escapeHtml(i18n(col.label))}${sortIndicator}${resizeHandle}</th>`;
			}
		}
		html += '</tr>';
		thead.innerHTML = html;
		// 绑定列宽拖拽事件
		initColumnResize();
	}

	/** 初始化列宽拖拽 */
	function initColumnResize() {
		document.querySelectorAll('.col-resize-handle').forEach((handle) => {
			handle.addEventListener('mousedown', (e) => {
				e.preventDefault();
				e.stopPropagation();
				const colKey = handle.dataset.col;
				const col = tableColumns.find(c => c.key === colKey);
				if (!col)
					return;
				columnResizeState = { active: true, colKey, startX: e.clientX, startWidth: col.width };
				handle.classList.add('active');
				document.addEventListener('mousemove', onColumnResizeMove);
				document.addEventListener('mouseup', onColumnResizeEnd);
			});
		});
	}

	function onColumnResizeMove(e) {
		if (!columnResizeState.active)
			return;
		const diff = e.clientX - columnResizeState.startX;
		const newWidth = Math.max(40, columnResizeState.startWidth + diff);
		const col = tableColumns.find(c => c.key === columnResizeState.colKey);
		if (col) {
			col.width = newWidth;
			// 更新对应列的 th 宽度
			const ths = document.querySelectorAll('#tableHead th');
			const visibleCols = tableColumns.filter(c => c.visible);
			const idx = visibleCols.findIndex(c => c.key === columnResizeState.colKey);
			if (idx >= 0 && ths[idx]) {
				ths[idx].style.width = `${newWidth}px`;
				ths[idx].style.minWidth = `${newWidth}px`;
			}
		}
	}

	function onColumnResizeEnd() {
		columnResizeState.active = false;
		document.querySelectorAll('.col-resize-handle').forEach(h => h.classList.remove('active'));
		document.removeEventListener('mousemove', onColumnResizeMove);
		document.removeEventListener('mouseup', onColumnResizeEnd);
		saveColumnConfig();
	}

	// ============ 表头拖拽排序 ============
	let dragSourceColKey = '';

	function onColumnDragStart(e, key) {
		dragSourceColKey = key;
		e.dataTransfer.effectAllowed = 'move';
		e.target.classList.add('dragging');
	}

	function onColumnDragOver(e) {
		e.preventDefault();
		e.dataTransfer.dropEffect = 'move';
	}

	function onColumnDragEnter(e, key) {
		e.preventDefault();
		if (key === dragSourceColKey)
			return;
		const th = e.target.closest('th');
		if (th)
			th.classList.add('drag-over');
	}

	function onColumnDragLeave(e) {
		const th = e.target.closest('th');
		if (th)
			th.classList.remove('drag-over');
	}

	function onColumnDrop(e, targetKey) {
		e.preventDefault();
		const th = e.target.closest('th');
		if (th)
			th.classList.remove('drag-over');
		if (!dragSourceColKey || dragSourceColKey === targetKey)
			return;
		if (dragSourceColKey === 'checkbox' || targetKey === 'checkbox')
			return;
		if (dragSourceColKey === 'actions' || targetKey === 'actions')
			return;

		const srcIdx = tableColumns.findIndex(c => c.key === dragSourceColKey);
		const tgtIdx = tableColumns.findIndex(c => c.key === targetKey);
		if (srcIdx < 0 || tgtIdx < 0)
			return;

		// 移动列位置
		const [moved] = tableColumns.splice(srcIdx, 1);
		tableColumns.splice(tgtIdx, 0, moved);
		saveColumnConfig();
		renderTableHead();
		renderTable(searchInput.value);
	}

	function onColumnDragEnd(e) {
		e.target.classList.remove('dragging');
		document.querySelectorAll('th.drag-over').forEach(th => th.classList.remove('drag-over'));
		dragSourceColKey = '';
	}

	/** 切换列排序 */
	function toggleColumnSort(key) {
		if (sortState.key === key) {
			// 循环：asc → desc → 取消
			if (sortState.direction === 'asc') {
				sortState.direction = 'desc';
			}
			else if (sortState.direction === 'desc') {
				sortState.key = '';
				sortState.direction = '';
			}
		}
		else {
			sortState.key = key;
			sortState.direction = 'asc';
		}
		renderTableHead();
		renderTable(searchInput.value);
	}

	/** 对数据排序 */
	function sortData(data) {
		if (!sortState.key || !sortState.direction)
			return data;
		const dir = sortState.direction === 'asc' ? 1 : -1;
		return [...data].sort((a, b) => {
			const k = sortState.key;
			let va, vb;
			if (k === 'designator') {
				va = a.designatorStr || '';
				vb = b.designatorStr || '';
			}
			else if (k === 'mpn') {
				va = a.mpn || '';
				vb = b.mpn || '';
			}
			else if (k === 'qty') {
				return (a.qty - b.qty) * dir;
			}
			else if (k === 'footprint') {
				va = a.pkg || '';
				vb = b.pkg || '';
			}
			else if (k === 'matchScore') {
				const ka = a.designatorList.join(',');
				const kb = b.designatorList.join(',');
				const mra = matchResults[ka] || {};
				const mrb = matchResults[kb] || {};
				const sa = mra.bestMatch ? calcMatchScore(a, mra.bestMatch) : (mra.matchScore || 0);
				const sb = mrb.bestMatch ? calcMatchScore(b, mrb.bestMatch) : (mrb.matchScore || 0);
				return (sa - sb) * dir;
			}
			else if (k === 'bindStatus') {
				const ab = a.designatorList.every(d => bindStatus[d]?.bound) ? 1 : 0;
				const bb = b.designatorList.every(d => bindStatus[d]?.bound) ? 1 : 0;
				return (ab - bb) * dir;
			}
			else if (k === 'boundPackage') {
				va = a.designatorList.map(d => bindStatus[d]?.deviceInfo?.package || '').find(Boolean) || '';
				vb = b.designatorList.map(d => bindStatus[d]?.deviceInfo?.package || '').find(Boolean) || '';
			}
			else if (k === 'boundSymbol') {
				va = a.designatorList.map(d => bindStatus[d]?.deviceInfo?.symbolName || bindStatus[d]?.deviceInfo?.name || '').find(Boolean) || '';
				vb = b.designatorList.map(d => bindStatus[d]?.deviceInfo?.symbolName || bindStatus[d]?.deviceInfo?.name || '').find(Boolean) || '';
			}
			else if (k.startsWith('custom_')) {
				// 自定义列排序：从 _raw 中读取
				const rawKey = k.slice(7);
				va = a._raw?.[rawKey] || a[rawKey] || '';
				vb = b._raw?.[rawKey] || b[rawKey] || '';
			}
			else {
				return 0;
			}
			// 字符串比较（支持数字混合排序）
			return va.localeCompare(vb, undefined, { numeric: true, sensitivity: 'base' }) * dir;
		});
	}

	function openColumnConfigModal() {
		const opener = document.activeElement;
		modalContainer.innerHTML = `<dialog id="columnSettings" class="column-settings" aria-labelledby="columnSettingsTitle">
			<header class="column-settings-header">
				<h2 id="columnSettingsTitle">${i18n('列设置')}</h2>
				<button type="button" class="btn-icon column-settings-close" data-action="close" aria-label="${escapeAttr(i18n('关闭'))}">×</button>
			</header>
			<div class="column-settings-body">
				<section class="column-settings-section" aria-labelledby="configuredColumnsTitle">
					<div class="column-settings-section-header">
						<h3 id="configuredColumnsTitle">${i18n('表格列')}</h3>
						<span id="columnVisibilityCount" class="column-settings-count" role="status"></span>
					</div>
					<p class="column-settings-hint">${i18n('勾选显示列，拖拽或使用箭头调整顺序')}</p>
					<div id="colSortList" class="column-settings-list"></div>
				</section>
				<section class="column-settings-section column-settings-available" aria-labelledby="bomColumnsTitle">
					<div class="column-settings-section-header">
						<h3 id="bomColumnsTitle">${i18n('添加BOM数据列')}</h3>
					</div>
					<input type="search" id="columnSettingsSearch" class="search-input column-settings-search"
						aria-label="${escapeAttr(i18n('搜索 BOM 字段'))}" placeholder="${escapeAttr(i18n('搜索 BOM 字段'))}">
					<div id="availableColumnList" class="column-settings-list"></div>
				</section>
			</div>
			<footer class="column-settings-footer">
				<button type="button" class="btn btn-primary" data-action="close">${i18n('完成')}</button>
			</footer>
		</dialog>`;

		const dialog = document.getElementById('columnSettings');
		const search = document.getElementById('columnSettingsSearch');
		search.addEventListener('input', renderAvailableColumns);
		dialog.addEventListener('close', () => {
			dialog.remove();
			if (opener?.isConnected)
				opener.focus();
		});
		dialog.addEventListener('change', (event) => {
			const toggle = event.target.closest('input[data-key]');
			if (toggle)
				toggleColumn(toggle.dataset.key, toggle.checked);
		});
		dialog.addEventListener('click', (event) => {
			const button = event.target.closest('button[data-action]');
			if (!button)
				return;
			const { action, key } = button.dataset;
			if (action === 'close') {
				dialog.close();
			}
			else if (action === 'add') {
				addCustomColumn(key);
				search.focus();
			}
			else if (action === 'remove') {
				const next = button.closest('.col-item').nextElementSibling || button.closest('.col-item').previousElementSibling;
				removeCustomColumn(key);
				focusConfiguredColumn(next?.dataset.key);
			}
			else {
				const row = button.closest('.col-item');
				const target = action === 'up' ? row.previousElementSibling : row.nextElementSibling;
				moveConfiguredColumn(key, target?.dataset.key);
				focusConfiguredColumn(key, action);
			}
		});
		renderConfiguredColumns();
		renderAvailableColumns();
		initColumnDragSort();
		dialog.showModal();
		dialog.querySelector('.column-settings-close').focus();
	}

	function renderConfiguredColumns() {
		const list = document.getElementById('colSortList');
		if (!list)
			return;
		const columns = tableColumns.filter(col => !col.fixed);
		const scroll = list.scrollTop;
		list.innerHTML = columns.map((col, idx) => {
			const key = escapeAttr(col.key);
			const label = col.key.startsWith('custom_') ? getBomColumnLabel(col.label) : i18n(col.label);
			const up = escapeAttr(i18n('上移 ${1}', label));
			const down = escapeAttr(i18n('下移 ${1}', label));
			const remove = escapeAttr(i18n('移除 ${1}', label));
			return `<div class="col-item" data-key="${key}">
				<span class="col-drag-handle" draggable="true" aria-hidden="true">⠿</span>
				<label class="column-settings-toggle"><input type="checkbox" data-key="${key}" ${col.visible ? 'checked' : ''}><span>${escapeHtml(label)}</span></label>
				<div class="column-settings-actions">
					<button type="button" class="column-settings-icon" data-action="up" data-key="${key}" title="${up}" aria-label="${up}" ${idx === 0 ? 'disabled' : ''}>↑</button>
					<button type="button" class="column-settings-icon" data-action="down" data-key="${key}" title="${down}" aria-label="${down}" ${idx === columns.length - 1 ? 'disabled' : ''}>↓</button>
					${col.key.startsWith('custom_') ? `<button type="button" class="column-settings-icon column-settings-remove" data-action="remove" data-key="${key}" title="${remove}" aria-label="${remove}">×</button>` : '<span class="column-settings-action-space" aria-hidden="true"></span>'}
				</div>
			</div>`;
		}).join('');
		list.scrollTop = scroll;
		updateColumnVisibilityCount();
	}

	function focusConfiguredColumn(key, action) {
		const list = document.getElementById('colSortList');
		const row = [...list.children].find(item => item.dataset.key === key) || list.firstElementChild;
		const button = action && row?.querySelector(`button[data-action="${action}"]:not(:disabled)`);
		(button || row?.querySelector('input'))?.focus();
	}

	function updateColumnVisibilityCount() {
		const count = document.getElementById('columnVisibilityCount');
		if (!count)
			return;
		const columns = tableColumns.filter(col => !col.fixed);
		count.textContent = i18n('显示 ${1} / ${2} 列', columns.filter(col => col.visible).length, columns.length);
	}

	function renderAvailableColumns() {
		const list = document.getElementById('availableColumnList');
		if (!list)
			return;
		const query = document.getElementById('columnSettingsSearch').value.trim().toLowerCase();
		const existing = new Set(tableColumns.map(col => col.key));
		const fields = bomColumns.filter(field => !existing.has(`custom_${field}`));
		const results = fields.filter(field => field.toLowerCase().includes(query) || getBomColumnLabel(field).toLowerCase().includes(query));
		list.innerHTML = results.length
			? results.map(field => `<button type="button" class="column-settings-add" data-action="add" data-key="${escapeAttr(field)}"><span aria-hidden="true">+</span>${escapeHtml(getBomColumnLabel(field))}</button>`).join('')
			: `<p class="column-settings-empty">${i18n(fields.length ? '未找到匹配的字段' : '没有可添加的 BOM 字段')}</p>`;
	}

	function initColumnDragSort() {
		const list = document.getElementById('colSortList');
		let source;
		let hovered;
		const clear = () => {
			source?.classList.remove('col-dragging');
			hovered?.classList.remove('col-drag-over');
			source = hovered = null;
		};
		list.addEventListener('dragstart', (event) => {
			const handle = event.target.closest('.col-drag-handle');
			if (!handle)
				return;
			source = handle.closest('.col-item');
			source.classList.add('col-dragging');
			event.dataTransfer.effectAllowed = 'move';
			event.dataTransfer.setData('text/plain', source.dataset.key);
		});
		list.addEventListener('dragover', (event) => {
			const target = event.target.closest('.col-item');
			if (!source || !target)
				return;
			event.preventDefault();
			event.dataTransfer.dropEffect = 'move';
			hovered?.classList.remove('col-drag-over');
			hovered = target === source ? null : target;
			hovered?.classList.add('col-drag-over');
		});
		list.addEventListener('drop', (event) => {
			if (!source)
				return;
			event.preventDefault();
			const from = source.dataset.key;
			const to = event.target.closest('.col-item')?.dataset.key;
			clear();
			moveConfiguredColumn(from, to);
		});
		list.addEventListener('dragend', clear);
	}

	function moveConfiguredColumn(fromKey, toKey) {
		const from = tableColumns.findIndex(col => !col.fixed && col.key === fromKey);
		const to = tableColumns.findIndex(col => !col.fixed && col.key === toKey);
		if (from < 0 || to < 0 || from === to)
			return;
		const [column] = tableColumns.splice(from, 1);
		tableColumns.splice(to, 0, column);
		applyColumnConfig();
		renderConfiguredColumns();
	}

	function applyColumnConfig() {
		saveColumnConfig();
		renderTableHead();
		renderTable(searchInput.value);
	}

	function toggleColumn(key, visible) {
		const col = tableColumns.find(c => c.key === key && !c.fixed);
		if (col) {
			col.visible = visible;
			applyColumnConfig();
			updateColumnVisibilityCount();
		}
	}

	function addCustomColumn(header) {
		const key = `custom_${header}`;
		if (!bomColumns.includes(header) || tableColumns.some(col => col.key === key))
			return;
		const actionsIdx = tableColumns.findIndex(col => col.key === 'actions');
		tableColumns.splice(actionsIdx, 0, { key, label: header, visible: true, fixed: false, width: 120, sortable: true });
		applyColumnConfig();
		renderConfiguredColumns();
		renderAvailableColumns();
	}

	function removeCustomColumn(key) {
		const idx = tableColumns.findIndex(col => col.key === key && col.key.startsWith('custom_'));
		if (idx < 0)
			return;
		tableColumns.splice(idx, 1);
		applyColumnConfig();
		renderConfiguredColumns();
		renderAvailableColumns();
	}


	// ============ 库列表管理 ============

	/** 加载库列表并填充下拉框 */
	async function loadLibraryList() {
		if (librariesLoaded)
			return;
		if (libraryListPromise)
			return libraryListPromise;
		libraryListPromise = loadLibraryListInternal();
		try {
			await libraryListPromise;
		}
		finally {
			libraryListPromise = null;
		}
	}

	async function loadLibraryListInternal() {
		try {
			const cached = await eda.sys_Storage.getExtensionUserConfig('bomLibraryListCache');
			const parsed = typeof cached === 'string' ? JSON.parse(cached) : cached;
			if (parsed?.libraryList) {
				libraryList = parsed.libraryList;
				specialLibraries = parsed.specialLibraries || [];
				renderLibrarySelect();
			}
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'Failed to read cached libraries:', err);
		}
		// 获取特殊库 UUID
		try {
			const uuids = await withTimeout(Promise.all([
				eda.lib_LibrariesList.getFavoriteLibraryUuid(),
				eda.lib_LibrariesList.getPersonalLibraryUuid(),
				eda.lib_LibrariesList.getProjectLibraryUuid(),
				eda.lib_LibrariesList.getSystemLibraryUuid(),
			]), 3000, 'special library list');
			specialLibraries = [
				{ name: i18n('收藏库'), uuid: uuids[0] || '' },
				{ name: i18n('个人库'), uuid: uuids[1] || '' },
				{ name: i18n('工程库'), uuid: uuids[2] || '' },
				{ name: i18n('系统库'), uuid: uuids[3] || '' },
			].filter(l => l.uuid);
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'Failed to get special libraries:', err);
		}
		// 获取全部库列表
		try {
			const libs = await withTimeout(eda.lib_LibrariesList.getAllLibrariesList(), 5000, 'library list');
			if (Array.isArray(libs)) {
				libraryList = libs.map(l => ({ name: l.name || l.friendlyName || '', uuid: l.uuid || '' })).filter(l => l.uuid);
				librariesLoaded = true;
				await eda.sys_Storage.setExtensionUserConfig('bomLibraryListCache', JSON.stringify({ libraryList, specialLibraries }));
			}
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'Failed to load library list:', err);
		}
		renderLibrarySelect();
	}

	/** 渲染库选择下拉框 */
	function renderLibrarySelect() {
		const select = document.getElementById('librarySelect');
		if (!select)
			return;
		let html = `<option value="">${escapeHtml(i18n('全部库'))}</option>`;
		// 特殊库（分组）
		if (specialLibraries.length) {
			html += `<optgroup label="${escapeAttr(i18n('快捷库'))}">`;
			for (const lib of specialLibraries) {
				html += `<option value="${escapeAttr(lib.uuid)}" ${selectedLibraryUuid === lib.uuid ? 'selected' : ''}>${escapeHtml(lib.name)}</option>`;
			}
			html += `</optgroup>`;
		}
		// 全部库列表（分组）
		if (libraryList.length) {
			html += `<optgroup label="${escapeAttr(i18n('全部库列表'))}">`;
			for (const lib of libraryList) {
				html += `<option value="${escapeAttr(lib.uuid)}" ${selectedLibraryUuid === lib.uuid ? 'selected' : ''}>${escapeHtml(lib.name)}</option>`;
			}
			html += `</optgroup>`;
		}
		select.innerHTML = html;
	}

	/** 切换选中库 */
	function onLibraryChange(uuid) {
		selectedLibraryUuid = uuid;
	}

	function showToast(msg, type = 'info') {
		const t = document.createElement('div');
		t.className = `toast ${type}`;
		t.textContent = msg;
		toastContainer.appendChild(t);
		setTimeout(() => t.remove(), 2800);
	}

	// ============ BOM 列映射（适配多格式表头） ============

	const COLUMN_ALIASES = {
		designator: ['designator', 'refdes', 'reference designator', '参考编号', '位号', 'designators', 'part reference'],
		value: ['name', 'value', 'part number', i18n('元件名称'), 'marking code', i18n('型号'), 'comment', 'device'],
		footprint: ['footprint', 'pcb decal', i18n('封装'), 'package'],
		quantity: ['quantity', 'qty', '数量', 'count'],
		manufacturer: ['manufacturer', 'manufacture', i18n('制造商'), 'brand', 'mfr'],
		description: ['description', 'desc', 'details', '说明', 'pcbfast remark', 'customer reply', 'remark'],
		mpn: ['mpn', 'manufacturer part', 'manufacturer part number', 'mfr part', 'mfr part number', 'details', 'supplier part', 'part number', '说明', 'marking code'],
		lcsc: ['lcsc', 'lcsc part', 'supplier part', '供应商编号', '立创编号', 'lcsc number', 'jlcpcb part'],
	};

	function normalizeHeader(h) {
		return String(h ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
	}

	function getBomColumnLabel(column) {
		return column === 'Origin Footprint' ? i18n('原封装') : column;
	}

	function findColumn(headers, role) {
		const aliases = COLUMN_ALIASES[role];
		const normalized = headers.map(normalizeHeader);
		for (const alias of aliases) {
			const idx = normalized.indexOf(alias);
			if (idx !== -1)
				return headers[idx];
		}
		return null;
	}

	function buildColumnMap(headers) {
		const roles = Object.keys(COLUMN_ALIASES);
		const map = {};
		for (const role of roles)
			map[role] = findColumn(headers, role);
		return map;
	}

	/**
	 * 解析位号：支持逗号、`e` 分隔符、范围 `C5-7` / `R1-R10`、混合
	 * 适配 A104 光机板（C10eC14 / C2-4eC11）等格式
	 */
	function normalizeDesignators(raw) {
		if (!raw)
			return [];
		const tokens = String(raw)
			.split(/[,;，；]+|(?<=\d)E(?=[A-Z])/i)
			.map(t => t.trim())
			.filter(Boolean);

		const result = [];
		for (const token of tokens) {
			const rangeMatch = token.match(/^([A-Z]+)(\d+)\s*[-–—]\s*(\d+)$/i);
			if (rangeMatch) {
				const prefix = rangeMatch[1];
				const start = Number.parseInt(rangeMatch[2], 10);
				const end = Number.parseInt(rangeMatch[3], 10);
				if (end >= start && end - start < 500) {
					for (let i = start; i <= end; i++)
						result.push(`${prefix}${i}`);
					continue;
				}
			}
			result.push(token);
		}
		return result;
	}

	function parseQuantity(raw, fallback = 1) {
		if (!raw)
			return fallback;
		const n = Number.parseInt(String(raw).replace(/\D/g, ''), 10);
		return Number.isNaN(n) ? fallback : Math.max(1, n);
	}

	function extractLcsc(text) {
		if (!text)
			return '';
		const m = String(text).match(/C\d{3,}/i);
		return m ? m[0].toUpperCase() : '';
	}

	function designatorSort(a, b) {
		const ma = a.match(/^([A-Z]*)(\d+)$/i);
		const mb = b.match(/^([A-Z]*)(\d+)$/i);
		if (ma && mb) {
			if (ma[1] !== mb[1])
				return ma[1].localeCompare(mb[1]);
			return Number.parseInt(ma[2], 10) - Number.parseInt(mb[2], 10);
		}
		return a.localeCompare(b);
	}

	/** 判断是否分类段/标题行（无有效位号） */
	function isSectionRow(row, desigCol) {
		if (!desigCol)
			return false;
		const des = String(row[desigCol] ?? '').trim();
		if (!des)
			return true;
		return !/[A-Z]+\d+/i.test(des) && !/\d/.test(des);
	}

	/**
	 * 将原始行分组标准化。键值对完全一致的器件合并为一组。
	 * 输出字段兼容旧调用：mpn/pkg 作为 value/footprint 的别名。
	 */
	function groupBomItems(rows, headers) {
		if (!rows.length)
			return [];
		bomColumns = headers.filter(h => !String(h).startsWith('_'));

		const colMap = buildColumnMap(headers);
		const desigCol = colMap.designator;
		if (!desigCol) {
			console.warn(PLUGIN_TAG, 'No designator column found:', headers);
			return [];
		}

		const dataRows = rows.filter(row => !isSectionRow(row, desigCol));
		const groupMap = new Map();

		for (const row of dataRows) {
			const designators = normalizeDesignators(String(row[desigCol] ?? ''));
			if (!designators.length)
				continue;

			const keyObj = {};
			for (const [k, v] of Object.entries(row)) {
				if (k === desigCol || k.startsWith('_'))
					continue;
				keyObj[k] = String(v ?? '');
			}
			const groupKey = JSON.stringify(keyObj);

			if (!groupMap.has(groupKey)) {
				groupMap.set(groupKey, {
					designators: new Set(),
					designatorLabels: {},
					raw: { ...row },
					quantity: 0,
					primitiveIds: {},
				});
			}
			const g = groupMap.get(groupKey);
			for (const d of designators) {
				const identity = row._instanceKey && designators.length === 1 ? row._instanceKey : d;
				g.designators.add(identity);
				g.designatorLabels[identity] = row._displayDesignator || d;
				if (row._primitiveId)
					g.primitiveIds[identity] = row._primitiveId;
			}
			g.quantity += parseQuantity(colMap.quantity ? String(row[colMap.quantity] ?? '') : '');
		}

		return Array.from(groupMap.values()).map((g) => {
			const desList = Array.from(g.designators).sort((a, b) => designatorSort(g.designatorLabels[a] || a, g.designatorLabels[b] || b));
			const displayList = desList.map(d => g.designatorLabels[d] || d);
			const value = colMap.value ? String(g.raw[colMap.value] ?? '').trim() : '';
			const footprint = colMap.footprint ? String(g.raw[colMap.footprint] ?? '').trim() : '';
			const manufacturer = colMap.manufacturer ? String(g.raw[colMap.manufacturer] ?? '').trim() : '';
			const description = colMap.description ? String(g.raw[colMap.description] ?? '').trim() : '';
			const mpn = colMap.mpn ? String(g.raw[colMap.mpn] ?? '').trim() : '';
			const lcsc = extractLcsc(colMap.lcsc ? String(g.raw[colMap.lcsc] ?? '').trim() : '');

			// 去除内部字段的 raw，供详情/导出
			const cleanRaw = {};
			for (const [k, v] of Object.entries(g.raw)) {
				if (!k.startsWith('_'))
					cleanRaw[k] = v;
			}

			return {
				designatorList: desList,
				designatorDisplayList: displayList,
				designatorLabels: g.designatorLabels,
				designatorStr: displayList.join(', '),
				value,
				footprint,
				pkg: footprint, // 兼容旧字段
				manufacturer,
				description,
				mpn,
				lcsc,
				qty: g.quantity || desList.length,
				_raw: cleanRaw,
				_primitiveIds: g.primitiveIds,
			};
		});
	}

	// ============ CSV / 编码处理 ============

	/** 根据 BOM 检测编码 */
	function detectEncoding(bytes) {
		if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE)
			return 'utf-16le';
		if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF)
			return 'utf-16be';
		return 'utf-8';
	}

	/** 解码字节数组，自动处理 UTF-16LE/BE/UTF-8（含 BOM） */
	function decodeBytes(data) {
		const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
		const encoding = detectEncoding(bytes);
		return new TextDecoder(encoding).decode(bytes);
	}

	function parseCsvLine(l) {
		const r = [];
		let c = '';
		let q = false;
		for (let i = 0; i < l.length; i++) {
			const ch = l[i];
			if (q) {
				if (ch === '"') {
					if (i + 1 < l.length && l[i + 1] === '"') {
						c += '"';
						i++;
					}
					else {
						q = false;
					}
				}
				else {
					c += ch;
				}
			}
			else {
				if (ch === '"') {
					q = true;
				}
				else if (ch === ',' || ch === '\t') {
					r.push(c.trim());
					c = '';
				}
				else {
					c += ch;
				}
			}
		}
		r.push(c.trim());
		return r;
	}

	/** 定位表头行（含 designator 类列），处理标题在表头上方的情况 */
	function findHeaderRow(rows) {
		for (let i = 0; i < Math.min(rows.length, 10); i++) {
			const normalized = rows[i].map(normalizeHeader);
			if (normalized.some(h => COLUMN_ALIASES.designator.includes(h)))
				return i;
		}
		return 0;
	}

	/** CSV 二维行 → { headers, data }，自动跳过标题行 */
	function rowsToObjects(rows) {
		if (!rows.length)
			return { headers: [], data: [] };
		const headerIdx = findHeaderRow(rows);
		const headers = rows[headerIdx];
		const data = [];
		for (let i = headerIdx + 1; i < rows.length; i++) {
			const cells = rows[i];
			if (!cells.length)
				continue;
			const obj = {};
			headers.forEach((h, idx) => {
				obj[h] = cells[idx] ?? '';
			});
			data.push(obj);
		}
		return { headers, data };
	}

	// ============ XLSX 解析（基于 JSZip） ============

	/** 列字母 → 0-based 索引（A=0, B=1, ..., Z=25, AA=26, ...） */
	function colLetterToIndex(ref) {
		const m = ref.match(/^([A-Z]+)/);
		if (!m)
			return 0;
		let n = 0;
		for (let i = 0; i < m[1].length; i++)
			n = n * 26 + (m[1].charCodeAt(i) - 64);
		return n - 1;
	}

	/**
	 * 用 JSZip 解析 XLSX 文件，返回二维字符串数组（保留列位置，空格填充）
	 * 替代 SheetJS，避免 COEP/CORS 限制
	 */
	async function parseXlsxWithJSZip(data) {
		const zip = await JSZip.loadAsync(data);

		// 读取共享字符串表
		let strings = [];
		const ssFile = zip.file('xl/sharedStrings.xml');
		if (ssFile) {
			const ssXml = await ssFile.async('string');
			const siMatches = ssXml.match(/<si>([\s\S]*?)<\/si>/g) || [];
			strings = siMatches.map((si) => {
				const tMatches = si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || [];
				return tMatches.map(t => t.replace(/<[^>]+>/g, '').replace(/&#10;/g, ' ')).join('');
			});
		}

		// 读取第一个工作表
		const sheetFile = zip.file('xl/worksheets/sheet1.xml');
		if (!sheetFile)
			return [];

		const sheetXml = await sheetFile.async('string');
		const rowMatches = sheetXml.match(/<row[^>]*>([\s\S]*?)<\/row>/g) || [];

		return rowMatches.map((rowXml) => {
			const tmp = [];
			let maxIdx = -1;
			let pos = 0;

			// 逐个查找 <c 开头的单元格
			while (pos < rowXml.length) {
				const cStart = rowXml.indexOf('<c', pos);
				if (cStart === -1)
					break;

				const afterC = cStart + 2;
				const selfClose = rowXml.indexOf('/>', afterC);
				const openClose = rowXml.indexOf('>', afterC);
				if (openClose === -1)
					break;

				const isSelfClose = selfClose !== -1 && selfClose < openClose;
				const tagEnd = isSelfClose ? selfClose : openClose;
				const attrs = rowXml.substring(afterC, tagEnd);

				// 提取 r 属性
				const rIdx = attrs.indexOf(' r="');
				if (rIdx !== -1) {
					const rValStart = rIdx + 4;
					const rValEnd = attrs.indexOf('"', rValStart);
					const ref = attrs.substring(rValStart, rValEnd);
					const idx = colLetterToIndex(ref);

					// 提取 t 属性（s=共享字符串）
					let typeVal = '';
					const tIdx = attrs.indexOf(' t="');
					if (tIdx !== -1) {
						const tValStart = tIdx + 4;
						const tValEnd = attrs.indexOf('"', tValStart);
						typeVal = attrs.substring(tValStart, tValEnd);
					}

					// 提取值
					let val = '';
					if (!isSelfClose) {
						const contentStart = tagEnd + 1;
						const contentEnd = rowXml.indexOf('</c>', contentStart);
						if (contentEnd !== -1) {
							const inner = rowXml.substring(contentStart, contentEnd);
							const vOpen = inner.indexOf('<v>');
							const isTOpen = inner.indexOf('<t>');
							if (vOpen !== -1) {
								const vClose = inner.indexOf('</v>', vOpen);
								if (vClose !== -1)
									val = inner.substring(vOpen + 3, vClose).trim();
							}
							else if (isTOpen !== -1) {
								const isTClose = inner.indexOf('</t>', isTOpen);
								if (isTClose !== -1)
									val = inner.substring(isTOpen + 3, isTClose).trim();
							}
						}
					}

					// 共享字符串查找
					if (typeVal === 's' && val) {
						const strIdx = Number.parseInt(val, 10);
						if (!Number.isNaN(strIdx))
							val = strings[strIdx] ?? val;
					}

					tmp.push({ idx, val });
					if (idx > maxIdx)
						maxIdx = idx;
				}
				pos = tagEnd + (isSelfClose ? 2 : 1);
			}

			// 填充空单元格保持列对齐
			const cells = [];
			for (let i = 0; i <= maxIdx; i++) {
				const found = tmp.find(t => t.idx === i);
				cells.push(found ? found.val : '');
			}
			return cells;
		});
	}

	// ============ EDA API 封装 ============

	function collectTabIds(splitScreen, result) {
		if (!splitScreen)
			return;
		for (const tab of splitScreen.tabs || [])
			result.add(tab.tabId);
		for (const child of splitScreen.children || [])
			collectTabIds(child, result);
	}

	function snapshotSchematicComponent(comp, documentInfo = {}) {
		const state = {
			designator: comp.getState_Designator(),
			primitiveId: comp.getState_PrimitiveId(),
			component: comp.getState_Component(),
			name: comp.getState_Name(),
			footprint: comp.getState_Footprint(),
			symbol: comp.getState_Symbol(),
			subPartName: comp.getState_SubPartName(),
			manufacturer: comp.getState_Manufacturer(),
			manufacturerId: comp.getState_ManufacturerId(),
			supplier: comp.getState_Supplier(),
			supplierId: comp.getState_SupplierId(),
			otherProperty: comp.getState_OtherProperty(),
		};
		return {
			documentUuid: documentInfo.uuid || '',
			documentName: documentInfo.name || '',
			parentSchematicUuid: documentInfo.parentSchematicUuid || '',
			getState_Designator: () => state.designator,
			getState_PrimitiveId: () => state.primitiveId,
			getState_Component: () => state.component,
			getState_Name: () => state.name,
			getState_Footprint: () => state.footprint,
			getState_Symbol: () => state.symbol,
			getState_SubPartName: () => state.subPartName,
			getState_Manufacturer: () => state.manufacturer,
			getState_ManufacturerId: () => state.manufacturerId,
			getState_Supplier: () => state.supplier,
			getState_SupplierId: () => state.supplierId,
			getState_OtherProperty: () => state.otherProperty,
		};
	}

	function getSchematicDeviceInfo(component, properties = component.getState_OtherProperty()) {
		const device = component.getState_Component();
		const symbol = component.getState_Symbol();
		const footprint = component.getState_Footprint();
		return {
			name: device?.name || '',
			uuid: device?.uuid || '',
			libraryUuid: device?.libraryUuid || '',
			symbolName: symbol?.name || '',
			symbolUuid: symbol?.uuid || '',
			symbolLibraryUuid: symbol?.libraryUuid || 'project',
			symbolSubPartName: component.getState_SubPartName() || '',
			package: footprint?.name || '',
			footprintUuid: footprint?.uuid || '',
			footprintLibraryUuid: footprint?.libraryUuid || 'project',
			lcsc: properties?.LCSC || properties?.['Supplier Part'] || properties?.['立创编号'] || '',
			manufacturer: component.getState_Manufacturer() || properties?.Manufacturer || '',
			mpn: component.getState_ManufacturerId() || '',
			_schematicInstance: true,
		};
	}

	function isSchematicDeviceBound(device) {
		if (!device.uuid)
			return false;
		if (bindDetectMode === 'fp')
			return !!device.footprintUuid;
		if (bindDetectMode === 'lcsc')
			return !!device.lcsc;
		if (bindDetectMode === 'fp_or_lcsc')
			return !!(device.footprintUuid || device.lcsc);
		return true;
	}

	/**
	 * 获取器件。全工程模式会逐页加载所有原理图，采集完成后恢复原标签页，
	 * 并关闭本次临时打开的标签页。
	 */
	async function getSchematicComponents(allSchematics = false) {
		if (!allSchematics) {
			const components = await eda.sch_PrimitiveComponent.getAll('part', false);
			const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
			for (const comp of components || []) {
				const primitiveId = comp.getState_PrimitiveId();
				if (primitiveId && doc?.uuid)
					primitiveIdToDocumentUuid[primitiveId] = doc.uuid;
			}
			return (components || []).map(comp => snapshotSchematicComponent(comp, doc));
		}

		Object.keys(primitiveIdToDocumentUuid).forEach(key => delete primitiveIdToDocumentUuid[key]);
		const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
		const originalDoc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
		const existingTabIds = new Set();
		collectTabIds(await eda.dmt_EditorControl.getSplitScreenTree(), existingTabIds);
		const temporaryTabIds = new Set();
		const seenPrimitiveIds = new Set();
		const components = [];

		try {
			for (const page of pages || []) {
				const tabId = await eda.dmt_EditorControl.openDocument(page.uuid);
				if (!tabId)
					continue;
				if (!existingTabIds.has(tabId))
					temporaryTabIds.add(tabId);
				await eda.dmt_EditorControl.activateDocument(tabId);
				const pageComponents = await eda.sch_PrimitiveComponent.getAll('part', false);
				for (const comp of pageComponents || []) {
					const primitiveId = comp.getState_PrimitiveId();
					if (!primitiveId || seenPrimitiveIds.has(primitiveId))
						continue;
					seenPrimitiveIds.add(primitiveId);
					primitiveIdToDocumentUuid[primitiveId] = page.uuid;
					components.push(snapshotSchematicComponent(comp, page));
				}
			}
		}
		finally {
			if (originalDoc?.tabId)
				await eda.dmt_EditorControl.activateDocument(originalDoc.tabId);
			for (const tabId of temporaryTabIds)
				await eda.dmt_EditorControl.closeDocument(tabId);
		}

		return components;
	}

	/** 激活 primitiveId 所属图页，供跨原理图绑定和还原使用。 */
	async function activatePrimitiveDocument(primitiveId) {
		const documentUuid = primitiveIdToDocumentUuid[primitiveId];
		if (!documentUuid)
			return;
		const current = await eda.dmt_SelectControl.getCurrentDocumentInfo();
		if (current?.uuid === documentUuid)
			return current.tabId;
		const tabId = await eda.dmt_EditorControl.openDocument(documentUuid);
		if (!tabId || !(await eda.dmt_EditorControl.activateDocument(tabId)))
			throw new Error(`Unable to activate schematic page: ${documentUuid}`);
		return tabId;
	}

	async function locateGroup(k) {
		const group = bomData.find(item => item.designatorList.join(',') === k);
		const identity = group?.designatorList.find(item => group._primitiveIds[item] || designatorToPrimitiveId[item]);
		const primitiveId = identity && (group._primitiveIds[identity] || designatorToPrimitiveId[identity]);
		if (!primitiveId) {
			showToast(i18n('未找到对应原理图器件'), 'error');
			return;
		}
		try {
			suppressSchematicSelectionSync = true;
			const tabId = await activatePrimitiveDocument(primitiveId);
			await eda.sch_SelectControl.doSelectPrimitives(primitiveId);
			await eda.dmt_EditorControl.zoomToSelectedPrimitives(tabId);
			setTimeout(() => {
				suppressSchematicSelectionSync = false;
			}, 600);
		}
		catch (err) {
			suppressSchematicSelectionSync = false;
			console.error(PLUGIN_TAG, 'Locate component failed:', err);
			showToast(i18n('定位原理图器件失败'), 'error');
		}
	}

	function findGroupKeyByPrimitiveId(primitiveId) {
		if (!primitiveId)
			return '';
		for (const group of bomData) {
			const key = group.designatorList.join(',');
			const primitiveIds = new Set(Object.values(group._primitiveIds || {}).filter(Boolean));
			for (const designator of group.designatorList) {
				const mapped = group._primitiveIds?.[designator] || designatorToPrimitiveId[designator];
				if (mapped)
					primitiveIds.add(mapped);
			}
			if (primitiveIds.has(primitiveId))
				return key;
		}
		return '';
	}

	function ensureAllStatusFiltersVisible() {
		for (const id of ['filterBound', 'filterPending', 'filterUnmatched']) {
			const checkbox = document.getElementById(id);
			if (checkbox)
				checkbox.checked = true;
		}
	}

	function focusGroupRow(k, options = {}) {
		if (!k)
			return false;
		focusedGroupKey = k;
		let row = [...(tableBody?.querySelectorAll('tr[data-key]') || [])].find(item => item.dataset.key === k);
		if (!row && options.ensureVisible !== false) {
			if (searchInput)
				searchInput.value = '';
			ensureAllStatusFiltersVisible();
			renderTable('');
			row = [...(tableBody?.querySelectorAll('tr[data-key]') || [])].find(item => item.dataset.key === k);
		}
		if (!row)
			return false;
		row.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
		row.classList.remove('located-pulse');
		void row.offsetWidth;
		row.classList.add('located-pulse');
		viewDetail(k);
		return true;
	}

	async function syncListToSelectedSchematicComponent() {
		if (suppressSchematicSelectionSync || !bomData.length)
			return;
		try {
			const primitiveIds = await eda.sch_SelectControl.getAllSelectedPrimitives_PrimitiveId();
			const key = (primitiveIds || []).map(findGroupKeyByPrimitiveId).find(Boolean);
			if (key)
				focusGroupRow(key);
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'sync selected schematic component to list failed:', err);
		}
	}

	function scheduleSchematicSelectionSync() {
		if (suppressSchematicSelectionSync)
			return;
		clearTimeout(schematicSelectionSyncTimer);
		schematicSelectionSyncTimer = setTimeout(() => {
			syncListToSelectedSchematicComponent().catch(err => console.warn(PLUGIN_TAG, 'selection sync failed:', err));
		}, 80);
	}

	/**
	 * 标准化器件搜索结果：API 字段名 → 内部统一字段名
	 * lib_Device.search() 返回：name, footprintName, supplierId, manufacturer, manufacturerId, description
	 * 内部统一使用：name, package, lcsc, manufacturer, mpn, description
	 */
	function normalizeDevice(d) {
		if (!d)
			return null;
		return {
			name: d.name || '',
			package: d.footprint?.name || d.footprintName || d.package || '',
			lcsc: d.supplierId || d.lcsc || '',
			manufacturer: d.manufacturer || '',
			mpn: d.manufacturerId || d.mpn || '',
			description: d.description || '',
			imageUrl: sanitizeImageUrl(d.imageUuid || d.imageUrl || ''),
			symbolUuid: d.symbol?.uuid || d.symbolUuid || '',
			symbolName: d.symbol?.name || d.symbolName || '',
			symbolLibraryUuid: d.symbol?.libraryUuid || d.symbolLibraryUuid || d.libraryUuid || '',
			footprintUuid: d.footprint?.uuid || d.footprintUuid || '',
			footprintLibraryUuid: d.footprint?.libraryUuid || d.footprintLibraryUuid || d.libraryUuid || '',
			uuid: d.uuid || d.targetUuid || '',
			libraryUuid: d.libraryUuid || d.targetLibraryUuid || '',
			targetUuid: d.targetUuid || d.uuid || '',
			targetLibraryUuid: d.targetLibraryUuid || d.libraryUuid || '',
			supplier: d.supplier || 'LCSC',
			otherProperty: d.otherProperty || null,
			_footprintOnly: d._footprintOnly === true,
		};
	}

	function normalizeFootprintMatch(footprint, libraryUuid) {
		return {
			name: footprint.name,
			package: footprint.name,
			footprintUuid: footprint.uuid || '',
			footprintLibraryUuid: libraryUuid === 'project' ? libraryUuid : footprint.libraryUuid || '',
			_footprintOnly: true,
			lcsc: '',
			manufacturer: '',
			description: footprint.description || '',
		};
	}

	function getDeviceCreateReference(device) {
		const uuid = device?.uuid || device?.targetUuid || device?.deviceUuid || '';
		const libraryUuid = device?.libraryUuid || device?.targetLibraryUuid || device?.deviceLibraryUuid || '';
		return uuid && libraryUuid ? { uuid, libraryUuid } : null;
	}

	function getPrimitiveIdOf(component) {
		return component?.getState_PrimitiveId?.() || component?.primitiveId || '';
	}

	function trimPropertyValue(value, limit = 255) {
		if (value === null || value === undefined)
			return value;
		if (typeof value === 'boolean' || typeof value === 'number')
			return value;
		const text = String(value);
		return text.length > limit ? text.slice(0, limit) : text;
	}

	function sanitizeOtherProperty(property) {
		const clean = {};
		for (const [key, value] of Object.entries(property || {}))
			clean[key] = trimPropertyValue(value);
		return clean;
	}

	function getPinIdentity(pin) {
		const pinNumber = String(pin?.getState_PinNumber?.() || '').trim();
		const pinName = String(pin?.getState_PinName?.() || '').trim();
		const x = Number(pin?.getState_X?.());
		const y = Number(pin?.getState_Y?.());
		return {
			pinNumber,
			pinName,
			x,
			y,
			keys: [
				pinNumber ? `num:${pinNumber}` : '',
				pinName ? `name:${pinName}` : '',
				Number.isFinite(x) && Number.isFinite(y) ? `xy:${Math.round(x * 1000) / 1000},${Math.round(y * 1000) / 1000}` : '',
			].filter(Boolean),
		};
	}

	async function getNoConnectedPinState(primitiveId) {
		try {
			const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId);
			return (pins || [])
				.filter(pin => pin?.getState_NoConnected?.())
				.map(getPinIdentity);
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'get no-connected pins failed:', err);
			return [];
		}
	}

	async function setPinNoConnected(pin, noConnected) {
		try {
			const asyncPin = pin?.toAsync?.() || pin;
			asyncPin?.setState_NoConnected?.(noConnected);
			if (asyncPin?.done)
				await asyncPin.done();
			return true;
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'set no-connected pin failed:', err);
			return false;
		}
	}

	async function clearNoConnectedPins(primitiveId) {
		try {
			const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId);
			for (const pin of pins || []) {
				if (pin?.getState_NoConnected?.())
					await setPinNoConnected(pin, false);
			}
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'clear no-connected pins failed:', err);
		}
	}

	function collectWirePoints(line) {
		if (!Array.isArray(line))
			return [];
		const segments = Array.isArray(line[0]) ? line : [line];
		const points = [];
		for (const segment of segments) {
			if (!Array.isArray(segment))
				continue;
			for (let i = 0; i + 1 < segment.length; i += 2) {
				const x = Number(segment[i]);
				const y = Number(segment[i + 1]);
				if (Number.isFinite(x) && Number.isFinite(y))
					points.push({ x, y });
			}
		}
		return points;
	}

	async function getCurrentWirePoints() {
		try {
			const wires = await eda.sch_PrimitiveWire.getAll();
			return (wires || []).flatMap(wire => collectWirePoints(wire?.getState_Line?.()));
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'get schematic wire points failed:', err);
			return [];
		}
	}

	function hasWireAtPoint(points, x, y) {
		return points.some(point => Math.abs(point.x - x) <= 0.5 && Math.abs(point.y - y) <= 0.5);
	}

	async function restoreNoConnectedPins(primitiveId, savedPins = []) {
		if (!savedPins.length)
			return;
		try {
			const savedKeys = new Set(savedPins.flatMap(pin => pin.keys || []));
			const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId);
			const wirePoints = await getCurrentWirePoints();
			for (const pin of pins || []) {
				const identity = getPinIdentity(pin);
				const shouldRestore = identity.keys.some(key => savedKeys.has(key));
				if (!shouldRestore)
					continue;
				if (hasWireAtPoint(wirePoints, identity.x, identity.y)) {
					console.warn(PLUGIN_TAG, 'Skip restoring no-connected mark on wired pin:', identity);
					continue;
				}
				await setPinNoConnected(pin, true);
			}
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'restore no-connected pins failed:', err);
		}
	}

	// ============ 渲染图获取 ============

	const renderImageCache = new LruCache(120);

	/** Blob → data URL（浏览器 FileReader） */
	function blobToDataUrl(blob) {
		return new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(reader.result);
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(blob);
		});
	}

	async function hasRenderDetails(blob) {
		const bitmap = await createImageBitmap(blob);
		try {
			const canvas = document.createElement('canvas');
			canvas.width = bitmap.width;
			canvas.height = bitmap.height;
			const ctx = canvas.getContext('2d', { willReadFrequently: true });
			ctx.drawImage(bitmap, 0, 0);
			return hasVisiblePixels(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
		}
		finally {
			bitmap.close();
		}
	}

	async function readLibraryRenderImage(type, uuid, libraryUuid, subPartName) {
		try {
			const blob = type === 'footprint'
				? await eda.lib_Footprint.getRenderImage({ footprintUuid: uuid, libraryUuid })
				: await eda.lib_Symbol.getRenderImage({ symbolUuid: uuid, libraryUuid, subPartName: subPartName || undefined });
			return blob && await hasRenderDetails(blob) ? sanitizeImageUrl(await blobToDataUrl(blob)) : null;
		}
		catch {
			return null;
		}
	}

	async function getOriginalFootprintPreview(uuid, projectLibraryUuid) {
		if (typeof eda.lib_Footprint.getDocumentSource !== 'function')
			return null;
		const readSource = async (footprintUuid, libraryUuid) => readFootprintPreviewSource(
			await eda.lib_Footprint.getDocumentSource(footprintUuid, libraryUuid).catch(() => null),
		);
		const project = await readSource(uuid, projectLibraryUuid);
		const reference = project?.reference;
		if (!reference || reference.libraryUuid === projectLibraryUuid)
			return null;
		const original = await readSource(reference.footprintUuid, reference.libraryUuid);
		if (original?.signature !== project.signature)
			return null;
		return readLibraryRenderImage('footprint', reference.footprintUuid, reference.libraryUuid);
	}

	/** 按所选库条目的 UUID 和库引用获取预览。 */
	async function tryGetRenderImage(type, uuid, libraryUuid, subPartName = '') {
		if (!uuid || !libraryUuid)
			return null;
		const isFootprint = type === 'footprint';
		// “project” 随当前工程变化，用实际工程 ID 区分缓存。
		const projectUuid = isFootprint || libraryUuid === 'project'
			? (await eda.dmt_Project.getCurrentProjectInfo().catch(() => null))?.uuid
			: null;
		const scope = libraryUuid === 'project' ? projectUuid : libraryUuid;
		const cacheKey = scope && `${type}:${scope}:${uuid}:${subPartName}`;
		if (cacheKey && renderImageCache.has(cacheKey))
			return renderImageCache.get(cacheKey);

		const isProjectFootprint = isFootprint && (libraryUuid === 'project' || libraryUuid === projectUuid);
		const alternateLibrary = libraryUuid === 'project' ? projectUuid : 'project';
		const libraries = isProjectFootprint && alternateLibrary ? [libraryUuid, alternateLibrary] : [libraryUuid];
		for (const library of libraries) {
			const url = await readLibraryRenderImage(type, uuid, library, subPartName);
			if (url) {
				if (cacheKey)
					renderImageCache.set(cacheKey, url);
				return url;
			}
		}
		// 工程库返回空图时，重新核对工程封装与原库记录，防止工程修改后继续显示旧图。
		return isProjectFootprint ? getOriginalFootprintPreview(uuid, projectUuid || libraryUuid) : null;
	}

	let editorTaskQueue = Promise.resolve();

	/** 依赖当前图页的原理图操作按入队顺序执行。 */
	function queueEditorTask(task) {
		const result = editorTaskQueue.then(task);
		editorTaskQueue = result.catch(() => {});
		return result;
	}

	/** 导入的实例可能保留原工程的库 ID，当前工程中仍有相同 UUID 的定义。 */
	async function getSchematicSymbolImage(uuid, libraryUuid, subPartName) {
		if (!uuid)
			return null;
		if (libraryUuid !== 'project') {
			const local = await eda.lib_Symbol.get(uuid, 'project').catch(() => null);
			if (local?.uuid === uuid) {
				const projectImage = await tryGetRenderImage('symbol', uuid, 'project', subPartName);
				if (projectImage)
					return projectImage;
			}
		}
		return tryGetRenderImage('symbol', uuid, libraryUuid, subPartName);
	}

	const deviceAssociationCache = new LruCache(250);

	/** 从器件库解析正式的符号/封装定义 UUID。实例状态中的 UUID 可能只是短 ID。 */
	async function resolveDeviceAssociation(device) {
		if (!device?.name)
			return null;
		const cacheKey = `${device.libraryUuid || ''}:${device.uuid || ''}:${device.name}`;
		if (deviceAssociationCache.has(cacheKey))
			return deviceAssociationCache.get(cacheKey);
		try {
			const results = await eda.lib_Device.search(device.name, device.libraryUuid || undefined);
			const exact = results?.find(item => item.uuid === device.uuid)
				|| results?.find(item => item.name === device.name) || results?.[0];
			const association = exact ? normalizeDevice(exact) : null;
			deviceAssociationCache.set(cacheKey, association);
			return association;
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'resolveDeviceAssociation failed:', err);
			deviceAssociationCache.set(cacheKey, null);
			return null;
		}
	}

	async function resolveRenderableByName(type, name, libraryUuid) {
		if (!name)
			return null;
		try {
			const api = type === 'symbol' ? eda.lib_Symbol : eda.lib_Footprint;
			const results = await api.search(name, libraryUuid || undefined);
			const exact = (results || []).find(item => item.name === name) || results?.[0];
			return exact ? { uuid: exact.uuid, libraryUuid: exact.libraryUuid, name: exact.name } : null;
		}
		catch {
			return null;
		}
	}

	async function resolveSymbolForBinding(originalSymbol, sourceDefinition, projectLibraryUuid) {
		if (!originalSymbol?.uuid)
			return null;
		const symbolLibraryUuid = sourceDefinition?.symbolLibraryUuid || sourceDefinition?.libraryUuid;
		if (sourceDefinition?.symbolUuid === originalSymbol.uuid && symbolLibraryUuid)
			return { uuid: originalSymbol.uuid, libraryUuid: symbolLibraryUuid };
		if (!originalSymbol.name)
			return null;
		const symbols = await eda.lib_Symbol.search(originalSymbol.name, projectLibraryUuid);
		const match = symbols?.find(item => item.uuid === originalSymbol.uuid && item.libraryUuid);
		return match ? { uuid: match.uuid, libraryUuid: match.libraryUuid } : null;
	}

	const previewDeviceCache = new LruCache(250);

	/** 预览以库器件 UUID 查出的关联为准，旧版接口回退到同 UUID 的搜索结果。 */
	async function findPreviewDevice(device) {
		const uuid = device.uuid || device.targetUuid;
		if (!uuid || (device._footprintOnly && !device._schematicInstance))
			return null;
		const libraryUuid = device._schematicInstance ? 'project' : device.libraryUuid || device.targetLibraryUuid || 'project';
		const scope = libraryUuid === 'project'
			? (await eda.dmt_Project.getCurrentProjectInfo().catch(() => null))?.uuid
			: libraryUuid;
		const key = scope && `${scope}:${uuid}`;
		if (key && previewDeviceCache.has(key))
			return previewDeviceCache.get(key);

		const matches = item => item?.uuid === uuid && (libraryUuid === 'project' || !item.libraryUuid || item.libraryUuid === libraryUuid);
		let record;
		try {
			record = await eda.lib_Device.get(uuid, libraryUuid);
		}
		catch {
			// 某些客户端的工程库不支持直接查询器件详情。
		}
		if (!matches(record)) {
			if (!device.name)
				return null;
			try {
				const results = await eda.lib_Device.search(device.name, libraryUuid);
				record = results?.find(matches);
			}
			catch {
				return null;
			}
		}
		if (!matches(record))
			return null;
		const definition = normalizeDevice({ ...record, libraryUuid: record.libraryUuid || libraryUuid });
		if (key)
			previewDeviceCache.set(key, definition);
		return definition;
	}

	async function fetchRenderImages(device, bindingContext) {
		if (!device)
			return {};
		const symbolLibrary = device.symbolLibraryUuid || device.libraryUuid || 'project';
		const definitionRequest = findPreviewDevice(device);
		const [initialSymbol, definition] = await Promise.all([
			device._schematicInstance
				? getSchematicSymbolImage(device.symbolUuid, symbolLibrary, device.symbolSubPartName)
				: tryGetRenderImage('symbol', device.symbolUuid, symbolLibrary, device.symbolSubPartName),
			definitionRequest,
		]);
		// 原理图实例可以覆盖库器件的封装，保留实例上的实际关联。
		const instanceFootprintUuid = device.footprintUuid ?? definition?.footprintUuid;
		const linkedFootprint = device._schematicInstance
			? (instanceFootprintUuid && { uuid: instanceFootprintUuid, libraryUuid: 'project', name: device.package })
			: getLinkedFootprint(definition) || getLinkedFootprint(device);
		let bindingFootprint = null;
		if (!linkedFootprint && bindingContext) {
			const { keepFootprint, keepSymbol, instance, originalFootprintName } = bindingContext;
			if (keepFootprint) {
				const currentFootprint = getLinkedFootprint(instance);
				bindingFootprint = keepSymbol && currentFootprint
					? { ...currentFootprint, libraryUuid: 'project' }
					: await findRetainedBindingFootprint(instance, currentFootprint).catch(() => null);
			}
			else {
				bindingFootprint = await findBindingFootprint(device, definition, originalFootprintName).catch(() => null);
			}
		}
		const footprint = linkedFootprint || bindingFootprint;
		const hasNewSymbol = !device._schematicInstance && definition?.symbolUuid
			&& (definition.symbolUuid !== device.symbolUuid || definition.symbolLibraryUuid !== symbolLibrary);
		const [symbolUrl, footprintUrl] = await Promise.all([
			!initialSymbol && hasNewSymbol ? tryGetRenderImage('symbol', definition.symbolUuid, definition.symbolLibraryUuid) : initialSymbol,
			tryGetRenderImage('footprint', footprint?.uuid, footprint?.libraryUuid || 'project'),
		]);
		return { symbolUrl, footprintUrl, footprintUuid: footprint?.uuid || '', footprintName: footprint?.name, bindingFootprint };
	}

	/**
	 * 搜索立创器件库
	 */
	async function searchDevice(keyword, libraryUuid = selectedLibraryUuid) {
		if (!keyword || !keyword.trim())
			return [];
		const kw = keyword.trim();
		loadLibraryList().catch(() => {});
		const cacheKey = `${matchTarget}:${libraryUuid}:${kw}`;
		if (searchCache.has(cacheKey))
			return searchCache.get(cacheKey);

		const libUuid = libraryUuid || undefined;
		try {
			let results;
			if (matchTarget === 'symbol') {
				results = await eda.lib_Symbol.search(kw, libUuid);
			}
			else if (matchTarget === 'footprint') {
				results = await eda.lib_Footprint.search(kw, libUuid);
			}
			else {
				results = await eda.lib_Device.search(kw, libUuid);
			}
			const safe = (results || []).map((item) => {
				if (matchTarget === 'footprint') {
					return normalizeFootprintMatch(item, libUuid);
				}
				if (matchTarget === 'symbol') {
					return normalizeDevice({
						...item,
						uuid: '',
						libraryUuid: '',
						symbol: { uuid: item.uuid || '', libraryUuid: libUuid === 'project' ? libUuid : item.libraryUuid || '', name: item.name || '' },
					});
				}
				return normalizeDevice(item);
			}).filter(Boolean);
			searchCache.set(cacheKey, safe);
			return safe;
		}
		catch (err) {
			console.error(PLUGIN_TAG, 'Search failed for', kw, 'target:', matchTarget, 'lib:', libUuid, err);
			return [];
		}
	}

	/**
	 * 通过 LCSC C 编号查询器件（经 bridge 验证：getByLcscIds 始终返回数组）
	 */
	async function getDeviceByLcsc(lcscId) {
		if (!lcscId || !lcscId.trim())
			return null;
		try {
			const results = await eda.lib_Device.getByLcscIds(lcscId.trim());
			if (Array.isArray(results) && results.length > 0)
				return normalizeDevice(results[0]);
			return null;
		}
		catch (err) {
			console.error(PLUGIN_TAG, 'getByLcscIds failed for', lcscId, err);
			return null;
		}
	}

	// ============ AI 匹配 ============

	/** 加载 AI 设置 */
	async function loadAISettings() {
		try {
			const raw = await eda.sys_Storage.getExtensionUserConfig('aiSettings');
			if (raw) {
				const parsed = JSON.parse(raw);
				Object.assign(aiSettings, parsed);
				// 恢复绑定选项
				if (parsed.bindOptions) {
					bindOptions.keepDesignatorId = parsed.bindOptions.keepDesignatorId ?? true;
					bindOptions.keepSymbol = parsed.bindOptions.keepSymbol ?? true;
					bindOptions.keepFootprint = parsed.bindOptions.keepFootprint ?? false;
				}
				if (parsed.bindDetectMode) {
					bindDetectMode = parsed.bindDetectMode;
				}
				// 恢复降级匹配封装设置
				if (parsed.fallbackFootprintEnabled !== undefined)
					fallbackFootprintEnabled = parsed.fallbackFootprintEnabled;
				if (parsed.footprintColumn !== undefined)
					footprintColumn = parsed.footprintColumn;
			}
		}
		catch (e) {
			console.warn(PLUGIN_TAG, 'loadAISettings failed', e);
		}
		updateMatchButtonText();
	}

	/** 保存 AI 设置 */
	async function saveAISettings() {
		try {
			await eda.sys_Storage.setExtensionUserConfig('aiSettings', JSON.stringify(aiSettings));
		}
		catch (e) {
			console.warn(PLUGIN_TAG, 'saveAISettings failed', e);
		}
	}

	/** 打开 AI 设置弹窗 */
	function openSettingsModal() {
		modalContainer.innerHTML = `<div class="modal-overlay">
			<div class="modal" style="width:480px;">
				<div class="modal-header">
					<h3>${i18n('设置')}</h3>
					<button class="btn-icon" onclick="this.closest('.modal-overlay').remove()">✕</button>
				</div>
				<div class="modal-body">
					<h4 style="margin-bottom:10px;font-size:14px;">${i18n('AI 匹配设置')}</h4>
					<div style="margin-bottom:14px;">
						<label style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:4px;">${i18n('API 地址（OpenAI 格式）')}</label>
						<input type="text" id="aiApiUrl" value="${aiSettings.apiUrl}" placeholder="https://api.openai.com/v1/chat/completions" style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;">
					</div>
					<div style="margin-bottom:14px;">
						<label style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:4px;">${i18n('API Key')}</label>
						<input type="password" id="aiApiKey" value="${aiSettings.apiKey}" placeholder="sk-..." style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;">
					</div>
					<div style="margin-bottom:14px;">
						<label style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:4px;">${i18n('模型')}</label>
						<input type="text" id="aiModel" value="${aiSettings.model}" placeholder="gpt-4o-mini" style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;">
					</div>
					<div style="display:flex;align-items:center;gap:8px;margin-bottom:14px;">
						<input type="checkbox" id="aiEnabled" ${aiSettings.enabled ? 'checked' : ''}>
						<label style="font-size:13px;cursor:pointer;" onclick="document.getElementById('aiEnabled').click()">${i18n('启用 AI 匹配')}</label>
					</div>
					<div style="border-top:1px solid var(--border);margin:4px 0 14px;padding-top:14px;">
						<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
							<input type="checkbox" id="aiBatchSend" ${aiSettings.batchSend ? 'checked' : ''} onchange="document.getElementById('batchSizeRow').style.display=this.checked?'':'none'">
							<label style="font-size:13px;cursor:pointer;" onclick="document.getElementById('aiBatchSend').click()">${i18n('组合发送（多个器件合并为一次请求）')}</label>
						</div>
						<div id="batchSizeRow" style="margin-bottom:10px;${aiSettings.batchSend ? '' : 'display:none;'}">
							<label style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:4px;">${i18n('模型最大上下文（K tokens）')}</label>
							<input type="number" id="aiContextSize" value="${aiSettings.contextSize}" min="4" max="10000" placeholder="128" style="width:120px;padding:8px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;">
						</div>
					</div>
					<div style="border-top:1px solid var(--border);margin:4px 0 14px;padding-top:14px;">
						<h4 style="margin-bottom:10px;font-size:14px;">${i18n('绑定功能设置')}</h4>
						<div style="display:flex;flex-direction:column;gap:8px;">
							<label style="display:flex;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--border-light);border-radius:6px;cursor:pointer;">
								<input type="checkbox" id="optKeepDesignatorId" ${bindOptions.keepDesignatorId ? 'checked' : ''}>
								<div><div style="font-weight:500;font-size:13px;">${i18n('保留位号和唯一ID')}</div><div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${i18n('绑定后保持原始器件的位号和唯一标识')}</div></div>
							</label>
							<label style="display:flex;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--border-light);border-radius:6px;cursor:pointer;">
								<input type="checkbox" id="optKeepSymbol" ${bindOptions.keepSymbol ? 'checked' : ''}>
								<div><div style="font-weight:500;font-size:13px;">${i18n('保留当前符号')}</div><div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${i18n('绑定时不替换器件的原理图符号')}</div></div>
							</label>
							<label style="display:flex;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--border-light);border-radius:6px;cursor:pointer;">
								<input type="checkbox" id="optKeepFootprint" ${bindOptions.keepFootprint ? 'checked' : ''}>
								<div><div style="font-weight:500;font-size:13px;">${i18n('保留当前封装')}</div><div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${i18n('绑定时不替换器件的PCB封装')}</div></div>
							</label>
						</div>
					</div>
					<div style="border-top:1px solid var(--border);margin:4px 0 14px;padding-top:14px;">
						<h4 style="margin-bottom:10px;font-size:14px;">${i18n('绑定检测')}</h4>
						<div style="margin-bottom:8px;">
							<select id="bindDetectMode" style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;background:var(--bg);">
								<option value="fp" ${bindDetectMode === 'fp' ? 'selected' : ''}>${i18n('检查 EasyEDA 封装')}</option>
								<option value="lcsc" ${bindDetectMode === 'lcsc' ? 'selected' : ''}>${i18n('检查 LCSC 编号')}</option>
								<option value="fp_or_lcsc" ${bindDetectMode === 'fp_or_lcsc' ? 'selected' : ''}>${i18n('检查封装或 LCSC')}</option>
								<option value="any" ${bindDetectMode === 'any' ? 'selected' : ''}>${i18n('有器件即可')}</option>
							</select>
						</div>
						<p style="font-size:11px;color:var(--text-muted);margin:0;">${i18n('选择判定器件为"已绑定"的条件')}</p>
					</div>
					<div style="border-top:1px solid var(--border);margin:4px 0 14px;padding-top:14px;">
						<h4 style="margin-bottom:10px;font-size:14px;">${i18n('主题设置')}</h4>
						<div style="margin-bottom:8px;">
							<select id="themeSelect" style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;background:var(--bg);">
								<option value="auto" ${themePreference === 'auto' ? 'selected' : ''}>${i18n('跟随系统')}</option>
								<option value="light" ${themePreference === 'light' ? 'selected' : ''}>${i18n('浅色')}</option>
								<option value="dark" ${themePreference === 'dark' ? 'selected' : ''}>${i18n('深色')}</option>
							</select>
						</div>
					</div>
					<div style="border-top:1px solid var(--border);margin:4px 0 14px;padding-top:14px;">
						<h4 style="margin-bottom:10px;font-size:14px;">${i18n('降级匹配封装')}</h4>
						<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
							<input type="checkbox" id="fallbackFootprint" ${fallbackFootprintEnabled ? 'checked' : ''} onchange="document.getElementById('fpColRow').style.display=this.checked?'':'none'">
							<label style="font-size:13px;cursor:pointer;" onclick="document.getElementById('fallbackFootprint').click()">${i18n('匹配不到器件时，自动搜索封装库匹配封装')}</label>
						</div>
						<div id="fpColRow" style="margin-bottom:10px;${fallbackFootprintEnabled ? '' : 'display:none;'}">
							<label style="font-size:12px;color:var(--text-muted);display:block;margin-bottom:4px;">${i18n('封装列（从 BOM 中选择封装对应的列）')}</label>
							<select id="footprintColumnSelect" style="width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:6px;font-size:13px;background:var(--bg);">
								<option value="">${i18n('-- 自动检测 --')}</option>
								${bomColumns.map(col => `<option value="${escapeAttr(col)}" ${footprintColumn === col ? 'selected' : ''}>${escapeHtml(getBomColumnLabel(col))}</option>`).join('')}
							</select>
						</div>
						<p style="font-size:11px;color:var(--text-muted);margin:0;">${i18n('开启后，标准匹配用封装列的值搜索封装库；AI 匹配会让 AI 推断封装名称后搜索。')}</p>
					</div>
				</div>
				<div class="modal-footer">
					<button class="btn btn-outline btn-sm" onclick="this.closest('.modal-overlay').remove()">${i18n('取消')}</button>
					<button class="btn btn-primary btn-sm" onclick="window.__app.saveAndCloseSettings()">${i18n('保存')}</button>
				</div>
			</div>
		</div>`;
	}

	/** 保存设置并关闭弹窗 */
	async function saveAndCloseSettings() {
		aiSettings.apiUrl = document.getElementById('aiApiUrl').value.trim();
		aiSettings.apiKey = document.getElementById('aiApiKey').value.trim();
		aiSettings.model = document.getElementById('aiModel').value.trim();
		aiSettings.enabled = document.getElementById('aiEnabled').checked;
		aiSettings.batchSend = document.getElementById('aiBatchSend').checked;
		const ctxVal = Number.parseInt(document.getElementById('aiContextSize')?.value || '128', 10);
		aiSettings.contextSize = Number.isNaN(ctxVal) || ctxVal < 4 ? 128 : ctxVal;
		// 读取绑定选项
		bindOptions.keepDesignatorId = document.getElementById('optKeepDesignatorId')?.checked ?? true;
		bindOptions.keepSymbol = document.getElementById('optKeepSymbol')?.checked ?? true;
		bindOptions.keepFootprint = document.getElementById('optKeepFootprint')?.checked ?? false;
		bindDetectMode = document.getElementById('bindDetectMode')?.value || 'fp_or_lcsc';
		aiSettings.bindOptions = { ...bindOptions };
		aiSettings.bindDetectMode = bindDetectMode;
		// 读取主题设置
		const newTheme = document.getElementById('themeSelect')?.value || 'auto';
		if (newTheme !== themePreference) {
			themePreference = newTheme;
			if (themePreference === 'auto') {
				try {
					lastSystemTheme = await eda.sys_Window.getCurrentTheme();
				}
				catch {}
			}
			applyTheme();
			try {
				await eda.sys_Storage.setExtensionUserConfig('themePreference', themePreference);
			}
			catch {}
		}
		// 读取降级匹配封装设置
		fallbackFootprintEnabled = document.getElementById('fallbackFootprint')?.checked || false;
		footprintColumn = document.getElementById('footprintColumnSelect')?.value || '';
		aiSettings.fallbackFootprintEnabled = fallbackFootprintEnabled;
		aiSettings.footprintColumn = footprintColumn;
		console.warn(PLUGIN_TAG, 'Settings saved, bindOptions:', JSON.stringify(bindOptions), 'fallbackFp:', fallbackFootprintEnabled, 'fpCol:', footprintColumn);
		await saveAISettings();
		document.querySelector('.modal-overlay')?.remove();
		updateMatchButtonText();
		// 重新检测绑定状态并刷新表格
		if (bomData.length) {
			await reDetectBindStatus();
			renderTable(searchInput.value);
		}
	}

	/** 更新匹配按钮文字（反映 AI 状态） */
	/** 重新检测所有器件的绑定状态（根据 bindDetectMode） */
	async function reDetectBindStatus() {
		try {
			const comps = await queueEditorTask(() => getSchematicComponents(true));
			if (!comps)
				return;
			for (const comp of comps) {
				const designator = comp.getState_Designator();
				if (!designator)
					continue;
				const primitiveId = comp.getState_PrimitiveId();
				const instanceKey = makeInstanceKey(comp.documentUuid || primitiveIdToDocumentUuid[primitiveId], primitiveId);
				const deviceInfo = getSchematicDeviceInfo(comp);
				schematicDevices.set(instanceKey, deviceInfo);
				if (isSchematicDeviceBound(deviceInfo)) {
					bindStatus[instanceKey] = {
						...bindStatus[instanceKey],
						bound: true,
						deviceInfo: { ...bindStatus[instanceKey]?.deviceInfo, ...deviceInfo },
					};
				}
				else if (bindStatus[instanceKey]?.bound) {
					// 不再满足绑定条件，清除
					delete bindStatus[instanceKey];
				}
			}
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'reDetectBindStatus failed:', err);
		}
	}

	function updateMatchButtonText() {
		const btn = document.getElementById('btnMatch');
		if (btn) {
			btn.textContent = aiSettings.enabled ? i18n('🤖 AI 匹配') : i18n('🔄 匹配');
		}
	}

	/**
	 * 调用 AI API（OpenAI Chat Completions 格式）
	 * 使用 eda.sys_ClientUrl.request() 发送 HTTP 请求
	 */
	async function callAI(messages) {
		if (!aiSettings.apiUrl || !aiSettings.apiKey) {
			throw new Error(i18n('未配置 AI API 地址或 Key'));
		}
		const body = JSON.stringify({
			model: aiSettings.model,
			messages,
			temperature: 0.3,
		});
		// 输出发送给 AI 的内容
		const logMessages = messages.map(m => `【${m.role}】${m.content.substring(0, 200)}${m.content.length > 200 ? '...' : ''}`).join('\n');
		console.warn(PLUGIN_TAG, '📤 发送 AI 请求:\n', `model: ${aiSettings.model}\n${logMessages}`);
		const response = await eda.sys_ClientUrl.request(
			aiSettings.apiUrl,
			'POST',
			body,
			{
				headers: {
					'Content-Type': 'application/json',
					'Authorization': `Bearer ${aiSettings.apiKey}`,
				},
			},
		);
		if (!response.ok) {
			const errText = await response.text().catch(() => '');
			console.error(PLUGIN_TAG, i18n('AI API 错误:'), response.status, errText);
			throw new Error(i18n('AI API 返回 ${1}: ${2}', response.status, errText.substring(0, 200)));
		}
		const data = await response.json();
		const content = data?.choices?.[0]?.message?.content || '';
		// 输出 AI 回复的内容
		console.warn(PLUGIN_TAG, '📥 AI 回复:', content.substring(0, 500) + (content.length > 500 ? '...' : ''));
		return content;
	}

	/**
	 * AI 匹配单个器件
	 * 1. 让 AI 生成搜索关键词
	 * 2. 用关键词搜索器件库
	 * 3. 让 AI 从结果中选出最佳匹配
	 */
	async function aiMatchSingle(g) {
		// 准备器件信息：遵循选中的封装列和匹配依据列
		const infoParts = [];
		// 封装列
		if (g.pkg) {
			infoParts.push(`Footprint: ${g.pkg}`);
		}
		// 匹配依据列
		for (const col of matchColumns) {
			const val = String(g._raw[col] || '').trim();
			if (val) {
				infoParts.push(`${col}: ${val}`);
			}
		}
		// 未选列时用默认字段
		if (!infoParts.length) {
			infoParts.push(`Value: ${g.value}`);
			infoParts.push(`Footprint: ${g.pkg}`);
			if (g.mpn) {
				infoParts.push(`MPN: ${g.mpn}`);
			}
		}
		const compInfo = infoParts.join(', ');

		// Step 1: 生成搜索关键词并搜索，支持 AI 重试
		let keyword = '';
		let results = [];
		const maxRetries = 3;
		const usedKeywords = [];

		// 辅助函数：清理 AI 返回的关键词（兼容 markdown 代码块）
		function cleanKeyword(resp) {
			let cleaned = resp;
			// 去除 markdown 代码块
			cleaned = cleaned.replace(/```json\s?/g, '').replace(/```\s?/g, '');
			// 尝试解析 JSON
			try {
				const parsed = JSON.parse(cleaned.trim());
				if (parsed.keyword) {
					return parsed.keyword.trim();
				}
				if (typeof parsed === 'string') {
					return parsed.trim();
				}
			}
			catch {
				// 非 JSON，按纯文本处理
			}
			return cleaned
				.replace(/^\s*[-•*]\s*/gm, '')
				.replace(/\*\*[^*]*\*\*/g, '')
				.split(/[\n\r]+/)
				.map(l => l.trim())
				.filter(l => l && !l.startsWith('#') && !l.startsWith('>') && !l.startsWith('💡'))
				.find(l => l.length > 1 && l.length < 50) || resp.trim().substring(0, 30);
		}

		// 辅助函数：搜索器件库（含降级策略）
		async function searchWithFallback(kw) {
			let r = await searchDevice(kw);
			if (!r.length && g.mpn && !usedKeywords.includes(g.mpn)) {
				r = await searchDevice(g.mpn);
			}
			if (!r.length && g.value) {
				const coreValue = g.value.replace(/\s*±?\d[\d.]*%\s*$/, '').trim();
				if (!usedKeywords.includes(coreValue)) {
					r = await searchDevice(coreValue);
				}
			}
			if (!r.length && g.value && g.pkg) {
				const coreValue = g.value.replace(/\s*±?\d[\d.]*%\s*$/, '').trim();
				r = await searchDevice(`${coreValue} ${g.pkg}`);
			}
			return r;
		}

		// 第一次搜索
		const firstKwResp = await callAI([
			{ role: 'system', content: '你是电子元器件选型专家。' },
			{ role: 'user', content: `根据器件信息生成一个最合适的立创商城搜索关键词。规则：1. 只返回JSON，不要任何解释。2. JSON格式：{"keyword":"搜索关键词"}。3. 英文型号优先。4. 如果有LCSC编号，优先使用。5. 关键词只能包含字母、数字、空格、连字符(-)和点号(.)，不要包含斜杠(/)等特殊符号。\n\n器件信息: ${compInfo}\n\n只返回JSON：` },
		]);
		keyword = cleanKeyword(firstKwResp);
		// 关键词格式校验：必须是合理长度的英文/数字关键词
		if (!keyword || keyword.length < 2 || keyword.length > 50) {
			// 格式不符，重试一次
			const retryResp = await callAI([
				{ role: 'system', content: '你是电子元器件选型专家。' },
				{ role: 'user', content: `上次生成格式不正确，请严格按照要求的JSON格式重新生成。JSON格式：{"keyword":"搜索关键词"}。只返回JSON，不要任何解释。\n\n器件信息: ${compInfo}\n\n只返回JSON：` },
			]);
			keyword = cleanKeyword(retryResp);
		}
		usedKeywords.push(keyword);
		results = await searchWithFallback(keyword);

		// 搜索无结果时，请求 AI 换关键词重试
		for (let emptyRetry = 0; emptyRetry < maxRetries && !results.length; emptyRetry++) {
			console.warn(PLUGIN_TAG, `关键词 "${keyword}" 搜索无结果，请求 AI 生成新关键词 (第 ${emptyRetry + 1} 次)`);
			const newKwResp = await callAI([
				{ role: 'system', content: '你是电子元器件选型专家。' },
				{ role: 'user', content: `之前的关键词在立创商城搜索不到结果，请换一个不同的关键词重试。规则：1. 只返回JSON，不要任何解释。2. JSON格式：{"keyword":"搜索关键词"}。3. 英文型号优先。4. 关键词只能包含字母、数字、空格、连字符(-)和点号(.)，不要包含斜杠(/)等特殊符号。5. 尝试用器件的核心型号（去掉封装后缀）搜索。6. 与之前的关键词不同。\n\n器件信息: ${compInfo}\n\n之前搜索过的关键词: ${usedKeywords.join(', ')}\n\n只返回JSON：` },
			]);
			keyword = cleanKeyword(newKwResp);
			if (!keyword || usedKeywords.includes(keyword))
				break;
			usedKeywords.push(keyword);
			results = await searchWithFallback(keyword);
		}

		// Step 2: 让 AI 判断匹配结果，若无匹配则重新搜索
		let aiIdx = 0;
		let aiReason = '';
		let finalResults = results;

		let aiNewKeyword = '';
		for (let retry = 0; retry < maxRetries && finalResults.length > 0; retry++) {
			aiNewKeyword = '';
			const topResults = finalResults.slice(0, 10).map((d, i) => ({
				idx: i,
				name: d.name,
				package: d.package,
				manufacturer: d.manufacturer,
				description: d.description,
			}));

			const matchResp = await callAI([
				{ role: 'system', content: '你是电子元器件选型专家。' },
				{ role: 'user', content: `从候选器件中选出与目标器件最匹配的一个。规则：1. 只返回JSON，不要任何文字、分析或解释。2. JSON格式：{"idx":数字,"reason":"一句话原因"}。3. 如果没有完全匹配的，选封装最接近的。4. 如果全部不匹配，返回 {"idx":-1,"reason":"无匹配"}\n\n目标器件: ${compInfo}\n\n候选器件:\n${JSON.stringify(topResults)}\n\n只返回JSON：` },
			]);

			// 解析 AI 响应
			try {
				const cleaned = matchResp.replace(/```json\s?/g, '').replace(/```\s?/g, '');
				// 检测空数组 []（无匹配）
				const arrayMatch = cleaned.match(/\[\s*\]/);
				if (arrayMatch) {
					aiIdx = -1;
				}
				else {
					// 提取 JSON 对象
					let jsonStr = '';
					let depth = 0;
					let start = -1;
					for (let ci = 0; ci < cleaned.length; ci++) {
						if (cleaned[ci] === '{') {
							if (depth === 0) {
								start = ci;
							}
							depth++;
						}
						else if (cleaned[ci] === '}') {
							depth--;
							if (depth === 0 && start !== -1) {
								jsonStr = cleaned.substring(start, ci + 1);
								break;
							}
						}
					}
					if (jsonStr) {
						const parsed = JSON.parse(jsonStr);
						// 检查必需字段是否存在
						const hasIdx = 'idx' in parsed || 'candidate' in parsed || 'match_idx' in parsed;
						if (!hasIdx) {
							// 格式不符，让 AI 重试
							console.warn(PLUGIN_TAG, 'AI 返回格式不符，要求重试');
							continue;
						}
						aiIdx = parsed.idx ?? parsed.candidate ?? parsed.match_idx ?? 0;
						aiReason = parsed.reason || '';
						// 检测 "无匹配" 模式
						const isNoMatch = parsed.result === 'none' || parsed.result === 'false'
							|| aiIdx === -1 || aiIdx === null
							|| aiReason.includes('无匹配') || aiReason.includes('不兼容')
							|| aiReason.includes('无法替代') || aiReason.includes('无合适');
						if (isNoMatch) {
							aiIdx = -1;
							// 从 AI 回复中提取新关键词
							aiNewKeyword = parsed.new_keyword || parsed.new_keyword_alt || parsed.alt_keyword || '';
						}
					}
				}
			}
			catch {
				console.warn(PLUGIN_TAG, 'AI response parse failed');
			}

			// AI 判断无匹配，用 AI 给出的新关键词重试
			if (aiIdx === -1) {
				// 如果 AI 没给新关键词，请求 AI 给出
				if (!aiNewKeyword) {
					const newKwResp = await callAI([
						{ role: 'system', content: '你是电子元器件选型专家。' },
						{ role: 'user', content: `之前的搜索i18n('未找到匹配器件')，请换一个不同的关键词。规则：1. 只返回JSON，不要任何解释。2. JSON格式：{"keyword":"搜索关键词"}。3. 英文型号优先。4. 如果有LCSC编号，优先使用。5. 不要返回标点符号或特殊字符。6. 与之前的关键词不同。\n\n器件信息: ${compInfo}\n\n之前搜索过的关键词: ${usedKeywords.join(', ')}\n\n只返回JSON：` },
					]);
					aiNewKeyword = cleanKeyword(newKwResp);
				}
				if (!aiNewKeyword || usedKeywords.includes(aiNewKeyword)) {
					break; // 无新关键词可试
				}
				console.warn(PLUGIN_TAG, `AI 判断无匹配（第 ${retry + 1} 次），新关键词: ${aiNewKeyword}`);
				usedKeywords.push(aiNewKeyword);
				finalResults = await searchWithFallback(aiNewKeyword);
				if (!finalResults.length) {
					break; // 无搜索结果
				}
				aiIdx = 0;
				aiReason = '';
				aiNewKeyword = '';
				continue; // 重新让 AI 判断
			}

			// AI 给出了有效匹配，跳出重试循环
			break;
		}

		if (!finalResults.length) {
			return { bestMatch: null, candidates: [], matchScore: 0, aiRecommended: false };
		}

		// 计算匹配度并排序
		const scored = finalResults.map(d => ({ device: d, score: calcMatchScore(g, d) })).sort((a, b) => b.score - a.score);

		// AI 判断无匹配时，降级为普通匹配（用 calcMatchScore 分数）
		if (aiIdx === -1) {
			const bestDevice = scored[0]?.device || null;
			return {
				bestMatch: bestDevice,
				candidates: scored,
				matchScore: scored[0]?.score || 0,
				aiRecommended: false,
				aiReason: i18n('AI 未找到匹配器件，已降级为普通匹配: ${1}', aiReason),
				aiKeyword: usedKeywords.join(' → '),
			};
		}

		// AI 给出有效匹配
		const bestDevice = finalResults[aiIdx] || scored[0]?.device || null;
		return {
			bestMatch: bestDevice,
			candidates: scored,
			matchScore: 100,
			aiRecommended: true,
			aiReason,
			aiKeyword: usedKeywords.join(' → '),
		};
	}

	/**
	 * AI 匹配全部器件
	 */
	async function aiMatchAll() {
		if (!aiSettings.enabled || !aiSettings.apiUrl || !aiSettings.apiKey) {
			showToast(i18n('请先配置 AI 设置'), 'error');
			openSettingsModal();
			return;
		}

		const total = bomData.length;
		if (!total)
			return;

		const progressBar = $('#progressBar');
		const progressFill = $('#progressFill');
		const progressText = $('#progressText');
		if (progressBar)
			show(progressBar);

		let completed = 0;
		const updateProgress = (msg) => {
			const pct = Math.round((completed / total) * 100);
			if (progressFill)
				progressFill.style.width = `${pct}%`;
			if (progressText)
				progressText.textContent = `${msg} ${completed}/${total} (${pct}%)`;
		};

		if (aiSettings.batchSend) {
			// ===== 组合发送模式 =====
			const charLimit = aiSettings.contextSize * 1024 * 3; // 1 token ≈ 3 字符

			// 为每个器件准备信息字符串并估算大小
			const items = bomData.map((g) => {
				const allFields = Object.entries(g._raw)
					.filter(([k, v]) => !k.startsWith('_') && v && String(v).trim())
					.map(([k, v]) => `${k}: ${v}`)
					.join(', ');
				return {
					g,
					key: g.designatorList.join(','),
					info: allFields || `Value: ${g.value}, Footprint: ${g.pkg}, MPN: ${g.mpn}`,
				};
			});

			// 按上下文大小打包
			const batches = [];
			let currentBatch = [];
			let currentSize = 0;
			const overhead = 500; // 预留 prompt 模板开销

			for (const item of items) {
				const itemSize = item.info.length + 50; // 额外开销（索引、分隔符等）
				if (currentSize + itemSize + overhead > charLimit && currentBatch.length > 0) {
					batches.push(currentBatch);
					currentBatch = [];
					currentSize = 0;
				}
				currentBatch.push(item);
				currentSize += itemSize;
			}
			if (currentBatch.length > 0)
				batches.push(currentBatch);

			// 逐批处理
			for (let bi = 0; bi < batches.length; bi++) {
				const batch = batches[bi];

				// Step 1: 批量生成搜索关键词
				const compList = batch.map((item, i) => `[${i}] ${item.info}`).join('\n');
				let keywords = [];
				try {
					const kwResp = await callAI([
						{ role: 'system', content: '你是电子元器件选型专家。' },
						{ role: 'user', content: `为每个器件生成一个立创商城搜索关键词。规则：1. 每个器件只返回一个关键词。2. 英文型号优先。3. 有LCSC编号优先使用。4. 只返回JSON数组，不要任何解释。格式：["keyword0","keyword1"]\n\n${batch.length} 个器件，请为每个生成一个搜索关键词：\n${compList}\n\n只返回JSON数组：` },
					]);
					const match = kwResp.match(/\[[\s\S]*\]/);
					if (match) {
						try {
							keywords = JSON.parse(match[0]);
						}
						catch {
							// 解析失败时逐行提取
							keywords = match[0].replace(/[[\]"]/g, '').split(',').map(s => s.trim());
						}
					}
					if (!keywords.length || keywords.length < batch.length) {
						// 补齐不足的关键词
						while (keywords.length < batch.length) keywords.push('');
					}
				}
				catch (err) {
					console.error(PLUGIN_TAG, 'Batch keyword generation failed', err);
				}

				// Step 2: 批量搜索器件库
				const searchResults = [];
				for (let i = 0; i < batch.length; i++) {
					const kw = (keywords[i] || '').trim().replace(/["'\n]/g, '');
					const results = kw ? await searchDevice(kw) : [];
					searchResults.push(results.slice(0, 5));
				}

				// Step 3: 批量让 AI 选择最佳匹配
				const matchInput = batch.map((item, i) => {
					const candidates = searchResults[i].map((d, j) => `  [${j}] ${d.name} | ${d.package} | ${d.manufacturer} | ${d.description}`).join('\n');
					return `器件[${i}]: ${item.info}\n候选:\n${candidates}`;
				}).join('\n\n');

				try {
					const matchResp = await callAI([
						{ role: 'system', content: '你是电子元器件选型专家。' },
						{ role: 'user', content: `为每个器件从候选中选出最佳匹配。返回 JSON 数组，每个元素 {"idx": 器件序号, "candidate": 候选序号, "reason": "原因"}。\n\n请为以下 ${batch.length} 个器件选择最佳匹配：\n${matchInput}` },
					]);
					const match = matchResp.match(/\[[\s\S]*\]/);
					const aiResults = match ? JSON.parse(match[0]) : [];

					for (let i = 0; i < batch.length; i++) {
						const aiResult = aiResults.find(r => r.idx === i) || {};
						const cIdx = aiResult.candidate ?? 0;
						const dev = searchResults[i][cIdx] || searchResults[i][0];
						const scored = (searchResults[i] || []).map(d => ({ device: d, score: calcMatchScore(batch[i].g, d) }));
						matchResults[batch[i].key] = {
							bestMatch: dev || null,
							candidates: scored,
							matchScore: dev ? 100 : 0,
							aiRecommended: !!dev,
							aiReason: aiResult.reason || '',
							aiKeyword: keywords[i] || '',
						};
						// 降级匹配封装
						if (!dev && fallbackFootprintEnabled) {
							const fpRes = await findFootprintFallbackAI(batch[i].g);
							if (fpRes.bestMatch)
								matchResults[batch[i].key] = fpRes;
						}
						batch[i].g.designatorList.forEach((d) => {
							if (!(d in bindStatus))
								bindStatus[d] = { bound: false, deviceInfo: null };
						});
						completed++;
					}
				}
				catch (err) {
					console.error(PLUGIN_TAG, 'Batch match failed', err);
					for (let i = 0; i < batch.length; i++) {
						matchResults[batch[i].key] = { bestMatch: null, candidates: [], matchScore: 0 };
						// 降级匹配封装
						if (fallbackFootprintEnabled) {
							const fpRes = await findFootprintFallbackAI(batch[i].g);
							if (fpRes.bestMatch)
								matchResults[batch[i].key] = fpRes;
						}
						completed++;
					}
				}

				updateProgress(i18n('AI 批量匹配 (${1}/${2}批)', bi + 1, batches.length));
				renderTable(searchInput.value);
			}
		}
		else {
			// ===== 逐个匹配模式 =====
			for (const g of bomData) {
				const key = g.designatorList.join(',');
				try {
					matchResults[key] = await aiMatchSingle(g);
					// 降级匹配封装
					if (!matchResults[key].bestMatch && fallbackFootprintEnabled) {
						const fpRes = await findFootprintFallbackAI(g);
						if (fpRes.bestMatch)
							matchResults[key] = fpRes;
					}
					g.designatorList.forEach((d) => {
						if (!(d in bindStatus))
							bindStatus[d] = { bound: false, deviceInfo: null };
					});
				}
				catch (err) {
					console.error(PLUGIN_TAG, 'AI match failed for', key, err);
					matchResults[key] = { bestMatch: null, candidates: [], matchScore: 0 };
					// 降级匹配封装
					if (fallbackFootprintEnabled) {
						const fpRes = await findFootprintFallbackAI(g);
						if (fpRes.bestMatch)
							matchResults[key] = fpRes;
					}
				}
				completed++;
				updateProgress(i18n('AI 匹配中'));
				renderTable(searchInput.value);
			}
		}

		if (progressBar)
			hide(progressBar);
		renderTable();
		showToast(i18n('AI 匹配完成，共 ${1} 组', total), 'success');
	}

	/**
	 * 绑定器件到原理图图元
	 *
	 * 流程（经 bridge 实测验证）：
	 * 1. 保存器件所有原始参数
	 * 2. LIB_Device.modify() 修改库器件的封装
	 * 3. sch_PrimitiveComponent.delete() 删除旧图元
	 * 4. sch_PrimitiveComponent.create() 创建新图元（自动使用更新后的封装）
	 * 5. sch_PrimitiveComponent.modify() 恢复所有原始参数
	 */
	/**
	 * 绑定封装到原理图器件
	 *
	 * 流程：
	 * 1. 记录原始器件全部信息
	 * 2. LIB_Device.modify() 修改库器件封装
	 * 3. 删除旧器件
	 * 4. 创建新器件（使用更新后的库器件）
	 * 5. 恢复所有原始参数
	 */

	async function resolveDeviceDefinition(info) {
		if (!info?.name)
			return null;
		try {
			const projectLibrary = await eda.lib_LibrariesList.getProjectLibraryUuid();
			const scopedLibraries = new Set([projectLibrary, info.libraryUuid].filter(Boolean));
			let hit;
			for (const library of scopedLibraries) {
				const results = await eda.lib_Device.search(info.name, library);
				hit = info.uuid ? results?.find(item => item.uuid === info.uuid) : results?.find(item => item.name === info.name);
				if (hit)
					break;
			}
			return hit ? normalizeDevice(hit) : null;
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'resolveDeviceDefinition failed:', err);
			return null;
		}
	}

	const bindingVariantCache = new LruCache(100);
	const projectFootprintCache = new LruCache(100);

	function getLinkedFootprint(device) {
		if (device?.footprintUuid) {
			return {
				uuid: device.footprintUuid,
				libraryUuid: device.footprintLibraryUuid || device.libraryUuid,
				name: device.package,
			};
		}
		return null;
	}

	async function findRetainedBindingFootprint(componentInfo, currentFootprint) {
		const definition = await resolveDeviceDefinition(componentInfo);
		return getLinkedFootprint(definition)
			|| await resolveRenderableByName('footprint', currentFootprint?.name, currentFootprint?.libraryUuid || componentInfo?.libraryUuid);
	}

	async function findBindingFootprint(deviceInfo, targetDefinition, originalFootprintName) {
		const linked = getLinkedFootprint(deviceInfo) || getLinkedFootprint(targetDefinition);
		if (linked)
			return linked;

		const names = new Set([deviceInfo.package || targetDefinition?.package, originalFootprintName, deviceInfo.name]
			.map(name => String(name ?? '').trim()).filter(Boolean));
		const projectLibraryUuid = await eda.lib_LibrariesList.getProjectLibraryUuid();
		const scopes = projectLibraryUuid ? [projectLibraryUuid, undefined] : [undefined];
		for (const name of names) {
			for (const scope of scopes) {
				const results = await eda.lib_Footprint.search(name, scope);
				const exact = new Map(results?.filter(item => item.uuid && item.name?.trim().toLowerCase() === name.toLowerCase())
					.map(item => [item.uuid, item]));
				if (exact.size > 1)
					return null;
				const [match] = exact.values();
				if (match) {
					const project = scope ? await eda.dmt_Project.getCurrentProjectInfo() : null;
					return { uuid: match.uuid, libraryUuid: project?.uuid || match.libraryUuid, name: match.name };
				}
			}
		}
		return null;
	}

	async function getBindingVariantLibraryUuids() {
		const candidates = [];
		try {
			candidates.push(await eda.lib_LibrariesList.getProjectLibraryUuid());
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'getProjectLibraryUuid failed:', err);
		}
		try {
			candidates.push(await eda.lib_LibrariesList.getPersonalLibraryUuid());
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'getPersonalLibraryUuid failed:', err);
		}
		return [...new Set(candidates.filter(Boolean))];
	}

	async function getOrCreateBindingVariant(deviceInfo, symbol, footprint, projectLibraryUuid) {
		if (!symbol)
			return null;
		const targetLibraryUuids = projectLibraryUuid ? [projectLibraryUuid] : await getBindingVariantLibraryUuids();
		if (!targetLibraryUuids.length)
			return null;
		const associationKey = `ref-v2|${symbol.libraryUuid}:${symbol.uuid}|${footprint?.libraryUuid || ''}:${footprint?.uuid || ''}`;
		const projectUuid = (await eda.dmt_Project.getCurrentProjectInfo())?.uuid || '';
		const variantKey = `${projectUuid}|${targetLibraryUuids.join(',')}|${associationKey}`;
		if (bindingVariantCache.has(variantKey))
			return bindingVariantCache.get(variantKey);
		const variantBaseName = String(deviceInfo.name || 'Device').slice(0, 42);
		const association = { symbol };
		if (footprint?.uuid && footprint?.libraryUuid)
			association.footprint = footprint;
		const property = {
			manufacturer: trimPropertyValue(deviceInfo.manufacturer) || null,
			manufacturerId: trimPropertyValue(deviceInfo.mpn) || null,
			supplier: trimPropertyValue(deviceInfo.supplier) || null,
			supplierId: trimPropertyValue(deviceInfo.lcsc) || null,
			addIntoBom: true,
			addIntoPcb: true,
		};
		for (const targetLibraryUuid of targetLibraryUuids) {
			const variantName = `BOM_${variantBaseName}_${stableHash(`${targetLibraryUuid}|${associationKey}`)}`;
			let definition;
			let uuid;
			try {
				const existing = await eda.lib_Device.search(variantName, targetLibraryUuid);
				definition = existing?.find(item => item.name === variantName);
				uuid = definition?.uuid;
			}
			catch (err) {
				console.warn(PLUGIN_TAG, 'search binding variant failed:', { targetLibraryUuid, error: err?.message || String(err) });
			}
			if (!uuid) {
				try {
					uuid = await eda.lib_Device.create(targetLibraryUuid, variantName, undefined, association, trimPropertyValue(deviceInfo.description) || '', property);
				}
				catch (err) {
					console.error(PLUGIN_TAG, 'create binding variant failed:', {
						error: err?.message || String(err),
						targetLibraryUuid,
						deviceUuid: deviceInfo.uuid || '',
						deviceLibraryUuid: deviceInfo.libraryUuid || '',
						symbol,
						footprint,
					});
				}
			}
			if (uuid) {
				if (projectLibraryUuid && !definition) {
					const variants = await eda.lib_Device.search(variantName, targetLibraryUuid);
					definition = variants?.find(item => item.uuid === uuid);
				}
				const reference = {
					uuid,
					libraryUuid: definition?.libraryUuid || targetLibraryUuid,
					symbolUuid: definition?.symbol?.uuid || definition?.symbolUuid,
					footprintUuid: definition?.footprint?.uuid || definition?.footprintUuid,
				};
				if (projectLibraryUuid && !reference.footprintUuid)
					return null;
				bindingVariantCache.set(variantKey, reference);
				return reference;
			}
		}
		return null;
	}

	async function resolveProjectFootprint(footprint, deviceInfo, originalDevice, originalSymbol) {
		const projectLibraryUuid = await eda.lib_LibrariesList.getProjectLibraryUuid();
		const project = await eda.dmt_Project.getCurrentProjectInfo();
		if (!projectLibraryUuid || !project?.uuid)
			return null;
		if (footprint.libraryUuid === projectLibraryUuid || footprint.libraryUuid === project.uuid)
			return { uuid: footprint.uuid };

		const key = `${project.uuid}:${footprint.libraryUuid}:${footprint.uuid}`;
		const cached = projectFootprintCache.get(key);
		if (cached)
			return { uuid: cached, key };
		const definition = await resolveDeviceDefinition(originalDevice);
		const symbol = await resolveSymbolForBinding(originalSymbol, definition, projectLibraryUuid);
		if (!symbol)
			return null;
		const variant = await getOrCreateBindingVariant(deviceInfo, symbol, footprint, projectLibraryUuid);
		if (!variant?.footprintUuid)
			return null;
		projectFootprintCache.set(key, variant.footprintUuid);
		return { uuid: variant.footprintUuid, key };
	}

	function getSavedComponentProperties(saved) {
		const cleared = Object.fromEntries((saved.addedProperties || []).map(key => [key, '']));
		return {
			manufacturer: trimPropertyValue(saved.manufacturer) || null,
			manufacturerId: trimPropertyValue(saved.manufacturerId) || null,
			supplier: trimPropertyValue(saved.supplier) || null,
			supplierId: trimPropertyValue(saved.supplierId) || null,
			otherProperty: { ...cleared, ...sanitizeOtherProperty(saved.otherProperty) },
		};
	}

	async function restoreComponentInPlace(primitiveId, saved) {
		const params = getSavedComponentProperties(saved);
		if (saved.footprintChanged)
			params.otherProperty.Footprint = saved.originalFootprint?.uuid || '';
		if (saved.symbolChanged) {
			params.otherProperty.Device = saved.deviceUuid || '';
			params.otherProperty.Symbol = saved.originalSymbol?.uuid || '';
		}
		const restored = await eda.sch_PrimitiveComponent.modify(primitiveId, params);
		if (restored && saved.symbolChanged)
			await restoreNoConnectedPins(primitiveId, saved.noConnectedPins);
		return restored;
	}

	async function bindProjectVariantInPlace(primitiveId, device, symbol, footprint, saved, modifyParams) {
		const projectLibraryUuid = await eda.lib_LibrariesList.getProjectLibraryUuid();
		const variant = projectLibraryUuid && await getOrCreateBindingVariant(device, symbol, footprint, projectLibraryUuid);
		if (!variant?.symbolUuid || !variant?.footprintUuid) {
			showToast(i18n('目标器件信息不完整或无可用库权限'), 'error');
			return false;
		}
		const wires = await eda.sch_PrimitiveWire.getAll();
		const wirePoints = (wires || []).flatMap(wire => collectWirePoints(wire?.getState_Line?.()));
		const oldPins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId);
		const wiredPins = (oldPins || []).map(getPinIdentity).filter(pin => hasWireAtPoint(wirePoints, pin.x, pin.y));
		saved.symbolChanged = true;
		saved.footprintChanged = true;
		const modified = await eda.sch_PrimitiveComponent.modify(primitiveId, {
			...modifyParams,
			otherProperty: { ...modifyParams.otherProperty, Device: variant.uuid, Symbol: variant.symbolUuid, Footprint: variant.footprintUuid },
		});
		if (!modified)
			return false;
		let current;
		let newPins;
		try {
			current = await eda.sch_PrimitiveComponent.get(primitiveId);
			newPins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId);
		}
		catch (err) {
			await restoreComponentInPlace(primitiveId, saved);
			throw err;
		}
		const currentFootprint = current?.getState_Footprint();
		const layout = (newPins || []).map(getPinIdentity);
		const keepsWiring = wiredPins.every(pin => layout.some(next => pin.pinNumber === next.pinNumber && hasWireAtPoint([next], pin.x, pin.y)));
		const matchesVariant = current?.getState_Component()?.uuid === variant.uuid
			&& current?.getState_Symbol()?.uuid === variant.symbolUuid
			&& currentFootprint?.uuid === variant.footprintUuid && currentFootprint.name;
		if (!matchesVariant || !keepsWiring) {
			if (!await restoreComponentInPlace(primitiveId, saved))
				console.error(PLUGIN_TAG, 'Could not restore the original component:', primitiveId);
			showToast(i18n(keepsWiring ? '重建器件失败' : '目标符号的已接线引脚编号或位置不同'), 'error');
			return false;
		}
		await restoreNoConnectedPins(primitiveId, saved.noConnectedPins);
		saved.modifiedInPlace = true;
		return { saved, newPrimitiveId: primitiveId, deviceInfo: getSchematicDeviceInfo(current) };
	}

	async function restoreSavedComponent(saved, deferIdentity = false) {
		const definition = await resolveDeviceDefinition({
			name: saved.deviceName || saved.name,
			uuid: saved.deviceUuid,
			libraryUuid: saved.libraryUuid,
		});
		if (!definition)
			return null;
		const restored = await eda.sch_PrimitiveComponent.create(
			{ uuid: definition.uuid, libraryUuid: definition.libraryUuid },
			saved.x,
			saved.y,
			saved.subPartName || '',
			saved.rotation,
			saved.mirror,
			saved.addIntoBom,
			saved.addIntoPcb,
		);
		if (!restored)
			return null;
		const restoredPrimitiveId = getPrimitiveIdOf(restored);
		if (!restoredPrimitiveId)
			return null;
		if (!restored.getState_Symbol()) {
			await eda.sch_PrimitiveComponent.delete(restoredPrimitiveId);
			return null;
		}
		const params = getSavedComponentProperties(saved);
		if (!deferIdentity) {
			params.designator = saved.designator || null;
			params.name = saved.name || null;
			params.uniqueId = saved.uniqueId || null;
		}
		const finalized = await eda.sch_PrimitiveComponent.modify(restoredPrimitiveId, params);
		if (finalized)
			await restoreNoConnectedPins(restoredPrimitiveId, saved.noConnectedPins);
		return finalized ? restored : null;
	}

	async function bindComponent(primitiveId, deviceInfo, options = {}) {
		console.warn(PLUGIN_TAG, 'bindComponent called, options:', JSON.stringify(bindOptions));
		if (!primitiveId) {
			console.warn(PLUGIN_TAG, 'No primitiveId, cannot bind');
			return false;
		}
		try {
			await activatePrimitiveDocument(primitiveId);
			const comps = await eda.sch_PrimitiveComponent.getAll('part', false);
			const comp = comps.find(c => c.getState_PrimitiveId() === primitiveId);
			if (!comp) {
				console.warn(PLUGIN_TAG, 'Component not found:', primitiveId);
				return false;
			}

			const compInfo = comp.getState_Component();
			const fpInfo = comp.getState_Footprint();
			const symInfo = comp.getState_Symbol();
			const saved = {
				designator: comp.getState_Designator(),
				name: comp.getState_Name(),
				uniqueId: comp.getState_UniqueId(),
				x: comp.getState_X(),
				y: comp.getState_Y(),
				rotation: comp.getState_Rotation(),
				mirror: comp.getState_Mirror(),
				addIntoBom: comp.getState_AddIntoBom(),
				addIntoPcb: comp.getState_AddIntoPcb(),
				manufacturer: comp.getState_Manufacturer(),
				manufacturerId: comp.getState_ManufacturerId(),
				supplier: comp.getState_Supplier(),
				supplierId: comp.getState_SupplierId(),
				otherProperty: comp.getState_OtherProperty(),
				subPartName: comp.getState_SubPartName() || '',
				libraryUuid: compInfo?.libraryUuid,
				deviceUuid: compInfo?.uuid,
				deviceName: compInfo?.name || '',
				originalSymbol: symInfo ? { uuid: symInfo.uuid, libraryUuid: symInfo.libraryUuid, name: symInfo.name || '' } : null,
				originalFootprint: fpInfo ? { uuid: fpInfo.uuid, libraryUuid: fpInfo.libraryUuid, name: fpInfo.name || '' } : null,
			};
			saved.noConnectedPins = await getNoConnectedPinState(primitiveId);

			const footprintOnly = options.footprintOnly === true || deviceInfo._footprintOnly === true;
			const keepSymbol = bindOptions.keepSymbol || footprintOnly;
			const keepFootprint = bindOptions.keepFootprint && !footprintOnly;

			// 合并 otherProperty（元数据总是更新）
			const mergedOther = { ...(saved.otherProperty || {}) };
			if (deviceInfo.name)
				mergedOther['LCSC Part Name'] = deviceInfo.name;
			if (deviceInfo.mpn)
				mergedOther['Manufacturer Part'] = deviceInfo.mpn;
			if (deviceInfo.manufacturer)
				mergedOther.Manufacturer = deviceInfo.manufacturer;
			if (deviceInfo.lcsc)
				mergedOther['Supplier Part'] = deviceInfo.lcsc;
			if (deviceInfo.package)
				mergedOther['Supplier Footprint'] = deviceInfo.package;
			if (deviceInfo.description)
				mergedOther.Description = deviceInfo.description;
			const cleanOther = sanitizeOtherProperty(mergedOther);
			saved.addedProperties = Object.keys(cleanOther).filter(key => !Object.hasOwn(saved.otherProperty || {}, key));

			const modifyParams = {
				manufacturer: trimPropertyValue(deviceInfo.manufacturer || saved.manufacturer) || null,
				manufacturerId: trimPropertyValue(deviceInfo.mpn || saved.manufacturerId) || null,
				supplier: trimPropertyValue(deviceInfo.supplier || saved.supplier) || null,
				supplierId: trimPropertyValue(deviceInfo.lcsc || saved.supplierId) || null,
				otherProperty: cleanOther,
			};
			if (bindOptions.keepDesignatorId) {
				modifyParams.designator = saved.designator;
				modifyParams.name = saved.name;
				modifyParams.uniqueId = saved.uniqueId;
			}

			// 场景 A：符号和封装都保留 → 仅更新元数据，不重建器件
			if (keepSymbol && keepFootprint) {
				const modified = await eda.sch_PrimitiveComponent.modify(primitiveId, modifyParams);
				saved.modifiedInPlace = true;
				return modified ? { saved, newPrimitiveId: primitiveId, deviceInfo: getSchematicDeviceInfo(modified) } : false;
			}

			// 解析原器件和目标器件的正式定义。实例中的短 UUID 不能直接用于创建或渲染。
			const directTargetDefinition = getDeviceCreateReference(deviceInfo);
			const association = !footprintOnly && await resolveDeviceAssociation(deviceInfo);
			const targetDefinition = association && (!directTargetDefinition || association.uuid === directTargetDefinition.uuid)
				? association
				: directTargetDefinition && { ...deviceInfo, ...directTargetDefinition };
			let targetFootprint = null;
			if (keepFootprint) {
				targetFootprint = await findRetainedBindingFootprint(compInfo, saved.originalFootprint);
			}
			else {
				targetFootprint = await findBindingFootprint(deviceInfo, targetDefinition, saved.otherProperty?.['Origin Footprint']);
				if (!targetFootprint) {
					showToast(i18n('未找到目标封装'), 'error');
					return false;
				}
			}

			if (keepSymbol) {
				const local = fpInfo?.uuid === targetFootprint.uuid && fpInfo.name
					? { uuid: fpInfo.uuid }
					: await resolveProjectFootprint(targetFootprint, deviceInfo, compInfo, saved.originalSymbol);
				if (!local) {
					showToast(i18n('未找到目标封装'), 'error');
					return false;
				}
				saved.footprintChanged = fpInfo?.uuid !== local.uuid || !fpInfo?.name;
				if (saved.footprintChanged)
					modifyParams.otherProperty.Footprint = local.uuid;
				const modified = await eda.sch_PrimitiveComponent.modify(primitiveId, modifyParams);
				if (!modified)
					return false;
				let current = modified;
				if (saved.footprintChanged) {
					current = await eda.sch_PrimitiveComponent.get(primitiveId);
					const actual = current?.getState_Footprint();
					if (actual?.uuid !== local.uuid || !actual.name) {
						if (local.key)
							projectFootprintCache.delete(local.key);
						if (!await restoreComponentInPlace(primitiveId, saved))
							console.error(PLUGIN_TAG, 'Could not restore the original footprint:', primitiveId);
						showToast(i18n('未找到目标封装'), 'error');
						return false;
					}
				}
				saved.modifiedInPlace = true;
				return { saved, newPrimitiveId: primitiveId, deviceInfo: getSchematicDeviceInfo(current) };
			}

			let targetSymbol = null;
			if (targetDefinition?.symbolUuid) {
				targetSymbol = { uuid: targetDefinition.symbolUuid, libraryUuid: targetDefinition.symbolLibraryUuid || targetDefinition.libraryUuid };
			}
			if (!targetSymbol && saved.originalSymbol?.name) {
				targetSymbol = await resolveRenderableByName('symbol', saved.originalSymbol.name, saved.originalSymbol.libraryUuid || compInfo?.libraryUuid);
			}
			if (!targetSymbol) {
				showToast(i18n('未找到目标符号'), 'error');
				return false;
			}

			let createDefinition;
			const targetCreateReference = getDeviceCreateReference(targetDefinition);
			const targetAlreadyHasFootprint = targetDefinition?.footprintUuid && targetDefinition.footprintUuid === targetFootprint?.uuid;
			if (!keepFootprint && !targetAlreadyHasFootprint)
				return await bindProjectVariantInPlace(primitiveId, deviceInfo, targetSymbol, targetFootprint, saved, modifyParams);
			if (!keepFootprint && targetCreateReference) {
				createDefinition = targetCreateReference;
			}
			else {
				const variant = await getOrCreateBindingVariant({ ...deviceInfo, ...(targetDefinition || {}) }, targetSymbol, targetFootprint);
				createDefinition = getDeviceCreateReference(variant);
				if (!createDefinition && keepFootprint && targetCreateReference) {
					// 工程库无创建符号权限时，仍使用目标器件完成绑定；此时不能保证保留原符号。
					createDefinition = targetCreateReference;
					showToast(i18n('工程库无创建权限，已使用目标器件符号'), 'info');
				}
			}
			if (!createDefinition) {
				console.error(PLUGIN_TAG, 'No usable target device definition:', {
					deviceUuid: deviceInfo.uuid || '',
					deviceLibraryUuid: deviceInfo.libraryUuid || '',
					targetUuid: targetDefinition?.uuid || '',
					targetLibraryUuid: targetDefinition?.libraryUuid || '',
				});
				showToast(i18n('目标器件信息不完整或无可用库权限'), 'error');
				return false;
			}

			// 两阶段替换：先创建并验证新器件，确认成功后才删除旧器件。
			// 创建前移除旧器件上的非连接标识，避免新符号/原导线重叠时触发 EasyEDA 连线冲突。
			await clearNoConnectedPins(primitiveId);
			let created;
			try {
				created = await eda.sch_PrimitiveComponent.create(
					createDefinition,
					saved.x,
					saved.y,
					saved.subPartName,
					saved.rotation,
					saved.mirror,
					saved.addIntoBom,
					saved.addIntoPcb,
				);
			}
			catch (err) {
				await restoreNoConnectedPins(primitiveId, saved.noConnectedPins);
				throw err;
			}
			if (!created) {
				await restoreNoConnectedPins(primitiveId, saved.noConnectedPins);
				showToast(i18n('重建器件失败'), 'error');
				return false;
			}
			const createdPrimitiveId = getPrimitiveIdOf(created);
			if (!createdPrimitiveId) {
				console.error(PLUGIN_TAG, 'Created component has no primitiveId:', created);
				await restoreNoConnectedPins(primitiveId, saved.noConnectedPins);
				showToast(i18n('重建器件失败'), 'error');
				return false;
			}
			const createdSymbol = created.getState_Symbol();
			const createdFootprint = created.getState_Footprint();
			if (!createdSymbol || (targetFootprint && !createdFootprint?.uuid)) {
				await eda.sch_PrimitiveComponent.delete(createdPrimitiveId);
				await restoreNoConnectedPins(primitiveId, saved.noConnectedPins);
				showToast(i18n('重建器件失败'), 'error');
				return false;
			}

			const temporaryParams = { ...modifyParams };
			delete temporaryParams.designator;
			delete temporaryParams.name;
			delete temporaryParams.uniqueId;
			const prepared = await eda.sch_PrimitiveComponent.modify(createdPrimitiveId, temporaryParams).catch((err) => {
				console.error(PLUGIN_TAG, 'Preparing replacement component failed:', createdPrimitiveId, err);
				return undefined;
			});
			if (!prepared) {
				await eda.sch_PrimitiveComponent.delete(createdPrimitiveId);
				await restoreNoConnectedPins(primitiveId, saved.noConnectedPins);
				return false;
			}
			const deleted = await eda.sch_PrimitiveComponent.delete(primitiveId);
			if (!deleted) {
				await eda.sch_PrimitiveComponent.delete(createdPrimitiveId);
				await restoreNoConnectedPins(primitiveId, saved.noConnectedPins);
				return false;
			}
			const finalized = await eda.sch_PrimitiveComponent.modify(createdPrimitiveId, modifyParams);
			if (!finalized) {
				console.error(PLUGIN_TAG, 'Failed to finalize replacement component:', createdPrimitiveId);
				await eda.sch_PrimitiveComponent.delete(createdPrimitiveId);
				const restored = await restoreSavedComponent(saved);
				const restoredPrimitiveId = getPrimitiveIdOf(restored);
				if (restoredPrimitiveId && primitiveIdToDocumentUuid[primitiveId])
					primitiveIdToDocumentUuid[restoredPrimitiveId] = primitiveIdToDocumentUuid[primitiveId];
				return false;
			}
			if (primitiveIdToDocumentUuid[primitiveId])
				primitiveIdToDocumentUuid[createdPrimitiveId] = primitiveIdToDocumentUuid[primitiveId];
			return { saved, newPrimitiveId: createdPrimitiveId, deviceInfo: getSchematicDeviceInfo(finalized) };
		}
		catch (err) {
			console.error(PLUGIN_TAG, 'Bind component failed', err);
			return false;
		}
	}

	/**
	 * 执行原理图 DRC 检查
	 */
	async function runDrcCheck() {
		try {
			const errors = await eda.sch_Drc.check(true, false, true);
			return Array.isArray(errors) ? errors : [];
		}
		catch (err) {
			console.error(PLUGIN_TAG, 'DRC check failed', err);
			return null;
		}
	}

	// ============ 匹配逻辑 ============

	/**
	 * 计算单个器件的匹配度
	 * 基于选定的多选匹配列计算分数
	 */
	/** BOM 列名 → 器件字段映射 */
	function bomColToDeviceField(col, device) {
		const c = col.toLowerCase();
		// 型号/名称/MPN
		if (['mpn', '型号', 'name', 'value', '元件名称', 'comment', 'part number', 'marking code', 'manufacturer part', 'manufacturer part number', 'mfr part', 'mfr part number'].some(k => c.includes(k) || c === k)) {
			return String(device.name || '').trim().toLowerCase();
		}
		// 封装
		if (['footprint', '封装', 'package', 'pcb decal'].some(k => c.includes(k) || c === k)) {
			return String(device.package || '').trim().toLowerCase();
		}
		// LCSC / 立创编号 / 供应商编号
		if (['lcsc', '立创编号', '供应商编号', 'supplier part', 'supplier'].some(k => c.includes(k) || c === k)) {
			return String(device.lcsc || '').trim().toLowerCase();
		}
		// 制造商
		if (['manufacturer', '制造商', 'brand', 'mfr'].some(k => c.includes(k) || c === k) && !c.includes('part')) {
			return String(device.manufacturer || '').trim().toLowerCase();
		}
		// 描述
		if (['description', '描述', '说明', 'desc', 'details', 'remark'].some(k => c.includes(k) || c === k)) {
			return String(device.description || '').trim().toLowerCase();
		}
		// 默认：尝试匹配 name
		return String(device.name || '').trim().toLowerCase();
	}

	function calcMatchScore(g, device, columns = matchColumns) {
		// 有选中列时，按选中列计算（只比对勾选列对应的器件字段）
		if (columns.length) {
			let matchedCols = 0;
			let totalCols = 0;
			for (const col of columns) {
				const bomVal = extractCoreValue(String(g._raw[col] || '')).trim().toLowerCase();
				if (!bomVal)
					continue;
				totalCols++;
				const devVal = bomColToDeviceField(col, device);
				if (!devVal)
					continue;
				// 完全匹配得 1 分，包含匹配得 0.5 分
				if (devVal === bomVal) {
					matchedCols += 1;
				}
				else if (devVal.includes(bomVal) || bomVal.includes(devVal)) {
					matchedCols += 0.5;
				}
			}
			if (totalCols > 0) {
				return Math.round((matchedCols / totalCols) * 100);
			}
		}

		// 无选中列时，按默认逻辑：MPN/值完全匹配=100，包含=85，否则=60
		const target = (g.mpn || g.value || '').toUpperCase();
		const devName = (device.name || '').toUpperCase();
		if (!target)
			return 60;
		if (devName === target)
			return 100;
		if (devName.includes(target) || target.includes(devName))
			return 85;
		return 60;
	}

	/**
	 * 提取核心值（去除容差、精度等后缀）
	 * "1K 5%" → "1K"
	 * "0.1uF 10%" → "0.1uF"
	 * "330R" → "330R"
	 */
	function extractCoreValue(val) {
		if (!val)
			return '';
		// 去除容差后缀（如 5%, 10%, ±1%）
		return val.replace(/\s*±?\d+(?:\.\d*)?%\s*$/, '').trim();
	}

	/**
	 * 封装降级匹配（标准路径）：用封装列的值搜索 lib_Footprint
	 */
	async function findFootprintFallback(g, libraryUuid = selectedLibraryUuid, search = keyword => eda.lib_Footprint.search(keyword, libraryUuid || undefined), column = footprintColumn) {
		let keyword = '';
		if (column)
			keyword = String(g._raw[column] || '').trim();
		if (!keyword)
			keyword = String(g.pkg || '').trim() || String(g._raw['Origin Footprint'] || '').trim();
		if (!keyword)
			return { bestMatch: null, candidates: [], matchScore: 0 };

		try {
			const fpResults = await search(keyword);
			if (!fpResults || !fpResults.length)
				return { bestMatch: null, candidates: [], matchScore: 0 };

			const candidates = fpResults.map(item => ({ device: normalizeFootprintMatch(item, libraryUuid), score: 100 }));
			return {
				bestMatch: candidates[0].device,
				candidates,
				matchScore: 100,
				footprintOnly: true,
			};
		}
		catch (err) {
			console.error(PLUGIN_TAG, 'Footprint fallback failed', err);
			return { bestMatch: null, candidates: [], matchScore: 0 };
		}
	}

	/**
	 * 封装降级匹配（AI 路径）：让 AI 根据匹配依据列推断封装关键词，搜索 lib_Footprint
	 */
	async function findFootprintFallbackAI(g) {
		const libraryUuid = selectedLibraryUuid;
		// 构建器件信息
		const infoParts = [];
		if (g.pkg)
			infoParts.push(`Footprint: ${g.pkg}`);
		for (const col of matchColumns) {
			const val = String(g._raw[col] || '').trim();
			if (val)
				infoParts.push(`${col}: ${val}`);
		}
		if (!infoParts.length) {
			infoParts.push(`Value: ${g.value}`);
			if (g.mpn)
				infoParts.push(`MPN: ${g.mpn}`);
		}
		const compInfo = infoParts.join(', ');

		// 让 AI 推断封装关键词
		let keyword = '';
		try {
			const resp = await callAI([
				{ role: 'system', content: '你是电子元器件选型专家。' },
				{ role: 'user', content: `器件找不到匹配的库器件，请根据器件信息推断出最可能的封装名称用于搜索封装库。规则：1. 只返回JSON，不要任何解释。2. JSON格式：{"keyword":"封装搜索关键词"}。3. 返回标准封装名称（如 SOIC-8, QFN-32, 0805, SOT-23 等）。4. 根据器件类型和参数推断封装。\n\n器件信息: ${compInfo}\n\n只返回JSON：` },
			]);
			const cleaned = resp.replace(/```json\s?/g, '').replace(/```\s?/g, '').trim();
			try {
				const parsed = JSON.parse(cleaned);
				keyword = parsed.keyword || (typeof parsed === 'string' ? parsed : '');
			}
			catch {
				keyword = cleaned.replace(/["']/g, '').substring(0, 50);
			}
		}
		catch (err) {
			console.error(PLUGIN_TAG, 'AI footprint keyword generation failed', err);
		}

		// AI 无结果时回退到标准路径
		if (!keyword)
			return findFootprintFallback(g, libraryUuid);

		try {
			const fpResults = await eda.lib_Footprint.search(keyword, libraryUuid || undefined);
			if (!fpResults || !fpResults.length)
				return findFootprintFallback(g, libraryUuid);

			const candidates = fpResults.map(item => ({ device: normalizeFootprintMatch(item, libraryUuid), score: 100 }));
			return {
				bestMatch: candidates[0].device,
				candidates,
				matchScore: 100,
				footprintOnly: true,
				aiKeyword: keyword,
			};
		}
		catch (err) {
			console.error(PLUGIN_TAG, 'AI footprint fallback search failed', err);
			return findFootprintFallback(g, libraryUuid);
		}
	}

	/**
	 * 对单个 BOM 分组执行匹配
	 * 使用选定的多选匹配列作为搜索关键词
	 */
	async function findMatches(g, search, columns) {
		// 构建搜索关键词：组合所有选中列的值
		let keyword = '';
		if (columns.length) {
			keyword = columns
				.map(c => String(g._raw[c] || '').trim())
				.filter(Boolean)
				.join(' ');
		}
		keyword = keyword || g.mpn || g.value || g.pkg || '';

		if (!keyword) {
			return { bestMatch: null, candidates: [], matchScore: 0 };
		}

		// 提取核心值（去除容差后缀）
		const coreKeyword = extractCoreValue(keyword);

		// 搜索器件库：先用核心值搜索，再用完整值搜索
		let results = await search(coreKeyword);
		if (!results.length && coreKeyword !== keyword) {
			results = await search(keyword);
		}
		// 若无结果且有 MPN，再用 MPN 搜索
		if (!results.length && g.mpn && keyword !== g.mpn) {
			results = await search(g.mpn);
		}

		if (!results.length) {
			return { bestMatch: null, candidates: [], matchScore: 0 };
		}

		// 计算每个结果的匹配度
		const scored = results.map(d => ({
			device: d,
			score: calcMatchScore(g, d, columns),
		})).sort((a, b) => b.score - a.score);

		const best = scored[0];
		return {
			bestMatch: best.device,
			candidates: scored, // 返回所有候选，按匹配度排序
			matchScore: best.score,
		};
	}

	/**
	 * 普通匹配只处理待绑定组和用户选中的组，每次最多并行 5 个库请求。
	 */
	async function matchAll() {
		const button = document.getElementById('btnMatch');
		if (button?.disabled)
			return;
		// AI 启用时走 AI 匹配
		if (aiSettings.enabled && aiSettings.apiUrl && aiSettings.apiKey) {
			await aiMatchAll();
			return;
		}

		const source = bomData;
		const groups = source.filter(g => g.designatorList.some(d => selectedDesignators.has(d) || !bindStatus[d]?.bound));
		const total = groups.length;
		if (!total) {
			if (source.length)
				showToast(i18n('没有待匹配的器件组，可勾选已绑定的组重新匹配'), 'info');
			return;
		}
		const libraryUuid = selectedLibraryUuid;
		const columns = matchColumns;
		const fallbackEnabled = fallbackFootprintEnabled;
		const fallbackColumn = footprintColumn;
		const schedule = createSearchQueue(5);
		const searchDevices = (keyword) => {
			const key = keyword.trim();
			return key ? schedule(`device:${key}`, () => source === bomData ? searchDevice(key, libraryUuid) : []) : [];
		};
		const searchFootprints = keyword => schedule(`footprint:${keyword}`, () => source === bomData ? eda.lib_Footprint.search(keyword, libraryUuid || undefined) : []);

		// 显示进度条
		const progressBar = $('#progressBar');
		const progressFill = $('#progressFill');
		const progressText = $('#progressText');
		if (button)
			button.disabled = true;
		if (progressFill)
			progressFill.style.width = '0%';
		if (progressText)
			progressText.textContent = i18n('匹配中 ${1}/${2} (${3}%)', 0, total, 0);
		if (progressBar)
			show(progressBar);

		let completed = 0;
		try {
			await Promise.all(groups.map(async (g) => {
				const key = g.designatorList.join(',');
				let result = await findMatches(g, searchDevices, columns);
				if (!result.bestMatch && fallbackEnabled && source === bomData) {
					const fpResult = await findFootprintFallback(g, libraryUuid, searchFootprints, fallbackColumn);
					if (fpResult.bestMatch)
						result = fpResult;
				}
				if (source !== bomData)
					return;
				matchResults[key] = result;
				// 初始化绑定状态
				g.designatorList.forEach((d) => {
					if (!(d in bindStatus))
						bindStatus[d] = { bound: false, deviceInfo: null };
				});
				completed++;

				// 更新进度
				const pct = Math.round((completed / total) * 100);
				if (progressFill)
					progressFill.style.width = `${pct}%`;
				if (progressText)
					progressText.textContent = i18n('匹配中 ${1}/${2} (${3}%)', completed, total, pct);
			}));
			if (source === bomData) {
				const matchedStatuses = new Set(groups
					.filter(g => matchResults[g.designatorList.join(',')]?.bestMatch)
					.map(getGroupStatus));
				for (const [status, id] of [['pending', 'filterPending'], ['bound', 'filterBound']]) {
					const filter = document.getElementById(id);
					if (filter && matchedStatuses.has(status))
						filter.checked = true;
				}
				renderTable(searchInput.value);
				showToast(i18n('匹配完成，共 ${1} 组', total), 'success');
			}
		}
		finally {
			if (progressBar)
				hide(progressBar);
			if (button)
				button.disabled = false;
		}
	}

	// ============ 表格渲染 ============

	/**
	 * 获取 BOM 组的状态：bound / pending / unmatched
	 */
	function getGroupStatus(g) {
		const k = g.designatorList.join(',');
		const allBound = g.designatorList.every(d => bindStatus[d]?.bound);
		if (allBound)
			return 'bound';
		const mr = matchResults[k];
		if (mr?.bestMatch)
			return 'pending';
		return 'unmatched';
	}

	/**
	 * 按状态过滤表格
	 */
	function filterByStatus() {
		renderTable(searchInput.value);
	}

	function renderTable(filterText = '') {
		const f = filterText.toLowerCase();
		const showBound = document.getElementById('filterBound')?.checked ?? true;
		const showPending = document.getElementById('filterPending')?.checked ?? true;
		const showUnmatched = document.getElementById('filterUnmatched')?.checked ?? true;

		// 动态渲染表头
		renderTableHead();
		updStats();
		btnBatchBind.disabled = ![...selectedDesignators].some(d => !bindStatus[d]?.bound);
		btnExport.disabled = !Object.values(bindStatus).some(b => b.bound);

		const filtered = bomData.filter((g) => {
			// 文本过滤（位号、型号、封装、值）
			if (f) {
				const matchDesignator = g.designatorStr.toLowerCase().includes(f);
				const matchMpn = (g.mpn || '').toLowerCase().includes(f);
				const matchPkg = (g.pkg || '').toLowerCase().includes(f);
				const matchValue = (g.value || '').toLowerCase().includes(f);
				if (!matchDesignator && !matchMpn && !matchPkg && !matchValue) {
					return false;
				}
			}
			// 状态过滤
			const status = getGroupStatus(g);
			if (status === 'bound' && !showBound)
				return false;
			if (status === 'pending' && !showPending)
				return false;
			if (status === 'unmatched' && !showUnmatched)
				return false;
			return true;
		});

		// 排序
		const sorted = sortData(filtered);

		if (!sorted.length) {
			tableBody.innerHTML = '';
			emptyState.textContent = i18n(bomData.length ? '没有符合当前筛选条件的器件' : '📭 暂无数据');
			show(emptyState);
			return;
		}

		const visibleCols = tableColumns.filter(c => c.visible);

		tableBody.innerHTML = sorted
			.map((g) => {
				const k = g.designatorList.join(',');
				const mr = matchResults[k] || {};
				const best = mr.bestMatch;
				const score = best ? calcMatchScore(g, best) : (mr.matchScore || 0);
				const allBound = g.designatorList.every(d => bindStatus[d]?.bound);
				const anySelected = g.designatorList.some(d => selectedDesignators.has(d));
				const expanded = expandedDesignatorSets.has(k);

				// 按可见列生成单元格
				let cells = '';
				for (const col of visibleCols) {
					if (col.key === 'checkbox') {
						cells += `<td onclick="event.stopPropagation();window.__app.toggleGroupSelect('${k}')"><span class="checkbox-custom ${anySelected ? 'checked' : ''}"></span></td>`;
					}
					else if (col.key === 'designator') {
						let dd = g.designatorStr;
						if (g.designatorList.length > 3 && !expanded) {
							dd = `${g.designatorDisplayList.slice(0, 3).join(', ')} ... <span class="designator-toggle" onclick="window.__app.toggleDesignatorExpand('${k}');event.stopPropagation();">(${i18n('共${1}个', g.designatorList.length)})</span>`;
						}
						cells += `<td class="cell-designator">${dd.includes('<span') ? escapeHtml(dd.split(' ... <span')[0]) + dd.substring(dd.indexOf(' ... <span')) : escapeHtml(dd)}</td>`;
					}
					else if (col.key === 'mpn') {
						cells += `<td>${escapeHtml(g.mpn || '-')}</td>`;
					}
					else if (col.key === 'qty') {
						cells += `<td style="text-align:center;">${g.qty}</td>`;
					}
					else if (col.key === 'footprint') {
						cells += `<td>${escapeHtml(g.pkg || '-')}</td>`;
					}
					else if (col.key === 'matchResult') {
						let mb = `<span class="badge badge-neutral">${i18n('未匹配')}</span>`;
						if (best && mr.footprintOnly)
							mb = `<span class="badge badge-info">📦 ${escapeHtml(best.name)}</span>`;
						else if (best && score >= 95)
							mb = `<span class="badge badge-success">✅ ${escapeHtml(best.name)} (${escapeHtml(best.package || '-')})</span>`;
						else if (best && score >= 60)
							mb = `<span class="badge badge-warning">⚠️ ${escapeHtml(best.name)} (${escapeHtml(best.package || '-')})</span>`;
						else if (best)
							mb = `<span class="badge badge-neutral">${escapeHtml(best.name)} (${escapeHtml(best.package || '-')})</span>`;
						cells += `<td>${mb}</td>`;
					}
					else if (col.key === 'matchScore') {
						cells += `<td style="font-weight:700;">${score}%${mr?.aiRecommended ? ' <span class="badge badge-success">🤖 AI</span>' : ''}</td>`;
					}
					else if (col.key === 'bindStatus') {
						cells += `<td>${allBound ? `<span class="badge badge-success">${i18n('已绑定')}</span>` : `<span class="badge badge-neutral">${i18n('未绑定')}</span>`}</td>`;
					}
					else if (col.key === 'boundPackage') {
						const boundPkg = g.designatorList.map(d => bindStatus[d]?.deviceInfo?.package || '').find(Boolean) || '';
						cells += `<td style="font-size:12px;color:${boundPkg ? 'var(--text)' : 'var(--text-muted)'};">${escapeHtml(boundPkg || '-')}</td>`;
					}
					else if (col.key === 'boundSymbol') {
						const boundSym = g.designatorList.map(d => bindStatus[d]?.deviceInfo?.symbolName || bindStatus[d]?.deviceInfo?.name || '').find(Boolean) || '';
						cells += `<td style="font-size:12px;color:${boundSym ? 'var(--text)' : 'var(--text-muted)'};">${escapeHtml(boundSym || '-')}</td>`;
					}
					else if (col.key.startsWith('custom_')) {
						// 自定义 BOM 数据列：从 _raw 中读取
						const rawKey = col.key.slice(7); // 去掉 'custom_' 前缀
						const val = g._raw?.[rawKey] || g[rawKey] || '-';
						cells += `<td title="${escapeAttr(val)}">${escapeHtml(val)}</td>`;
					}
					else if (col.key === 'actions') {
						cells += `<td onclick="event.stopPropagation();">`;
						if (best) {
							// 已匹配：详情 + 解绑
							cells += `<button class="btn btn-outline btn-xs" onclick="window.__app.viewDetail('${k}')">${i18n('详情')}</button>`;
							cells += `<button class="btn btn-outline btn-xs" onclick="window.__app.unbindGroup('${k}')">${i18n('解绑')}</button>`;
						}
						else {
							// 未匹配：手动
							cells += `<button class="btn btn-outline btn-xs" onclick="window.__app.manualMatch('${k}')">${i18n('手动')}</button>`;
						}
						cells += `</td>`;
					}
				}

				const primitiveIds = [...new Set(g.designatorList.map(d => g._primitiveIds?.[d] || designatorToPrimitiveId[d]).filter(Boolean))];
				const rowClass = [anySelected ? 'selected' : '', focusedGroupKey === k ? 'located' : ''].filter(Boolean).join(' ');
				return `<tr class="${rowClass}" data-key="${escapeAttr(k)}" data-primitive-ids="${escapeAttr(primitiveIds.join(','))}" onclick="window.__app.onGroupClick(event,'${k}')">${cells}</tr>`;
			})
			.join('');

		hide(emptyState);
	}

	function updStats() {
		const counts = { bound: 0, pending: 0, unmatched: 0 };
		for (const group of bomData)
			counts[getGroupStatus(group)]++;
		$('#statBound').textContent = counts.bound;
		$('#statPending').textContent = counts.pending;
		$('#statUnmatched').textContent = counts.unmatched;
		$('#statTotal').textContent = bomData.length;
	}

	/**
	 * 更新封装列下拉菜单（单选）
	 */
	function updateFootprintColSelect() {
		const select = document.getElementById('footprintColSelect');
		if (!select)
			return;

		const prev = select.value;
		select.innerHTML = '<option value="">--</option>';

		for (const col of bomColumns) {
			const option = document.createElement('option');
			option.value = col;
			option.textContent = col;
			if (col === prev)
				option.selected = true;
			select.appendChild(option);
		}

		// 自动选择封装列
		if (!prev) {
			const fpKeywords = ['footprint', 'pcb decal', i18n('封装'), 'package', 'supplier footprint'];
			for (const col of bomColumns) {
				if (fpKeywords.some(k => col.toLowerCase().includes(k))) {
					select.value = col;
					break;
				}
			}
		}
	}

	/**
	 * 打开匹配依据列弹窗（复选框）
	 */
	function openMatchColumnsModal() {
		let bodyHtml = `<p style="font-size:12px;color:var(--text-muted);margin-bottom:12px;">${i18n('勾选的列将作为搜索关键词组合')}</p>`;

		for (const col of bomColumns) {
			const checked = matchColumns.includes(col) ? 'checked' : '';
			bodyHtml += `<label style="display:flex;align-items:center;gap:8px;padding:8px 12px;margin:4px 0;border:1px solid var(--border-light);border-radius:6px;cursor:pointer;">
				<input type="checkbox" value="${escapeAttr(col)}" ${checked} onchange="window.__app.onMatchColChange()">
				<span>${escapeHtml(getBomColumnLabel(col))}</span>
			</label>`;
		}

		modalContainer.innerHTML = `<div class="modal-overlay" id="matchColsOverlay">
			<div class="modal" style="width:400px;">
				<div class="modal-header">
					<h3>${i18n('选择匹配依据列')}</h3>
					<button class="btn-icon" onclick="this.closest('.modal-overlay').remove()">✕</button>
				</div>
				<div class="modal-body">
					${bodyHtml}
				</div>
				<div class="modal-footer">
					<button class="btn btn-outline btn-sm" onclick="window.__app.clearMatchColumns()">${i18n('清空')}</button>
					<button class="btn btn-primary btn-sm" onclick="document.getElementById('matchColsOverlay').remove()">${i18n('确定')}</button>
				</div>
			</div>
		</div>`;
	}

	/** 保存匹配依据列设置 */
	/** 匹配依据列复选框变化 */
	function onMatchColChange() {
		const checkboxes = document.querySelectorAll('#matchColsOverlay input[type="checkbox"]:checked');
		matchColumns = [...checkboxes].map(cb => cb.value);
		renderMatchTags();
	}

	/** 清空匹配依据列 */
	function clearMatchColumns() {
		matchColumns = [];
		document.querySelectorAll('#matchColsOverlay input[type="checkbox"]').forEach(cb => cb.checked = false);
		renderMatchTags();
	}

	/** 渲染匹配依据列标签 */
	function renderMatchTags() {
		const tagsEl = document.getElementById('matchColumnsTags');
		if (!tagsEl)
			return;
		tagsEl.innerHTML = matchColumns.map(c =>
			`<span class="tag">${escapeHtml(getBomColumnLabel(c))}<span data-column="${escapeAttr(c)}" onclick="window.__app.removeMatchColumn(this.dataset.column)" style="cursor:pointer;">×</span></span>`,
		).join('');
	}

	/** 移除单个匹配依据列 */
	function removeMatchColumn(col) {
		matchColumns = matchColumns.filter(c => c !== col);
		renderMatchTags();
	}

	/**
	 * 更新匹配列（兼容旧调用）
	 */
	function updateMatchColumns() {
		updateFootprintColSelect();
		renderMatchTags();
	}

	// ============ 详情面板 ============

	function getBoundDevice(group) {
		for (const designator of group?.designatorList || []) {
			const status = bindStatus[designator];
			if (status?.bound && status.deviceInfo)
				return status.deviceInfo;
		}
		return null;
	}

	function getPendingSchematicDevice(group) {
		for (const designator of group.designatorList) {
			if (!bindStatus[designator]?.bound && schematicDevices.has(designator))
				return schematicDevices.get(designator);
		}
		return null;
	}

	async function viewDetail(k) {
		currentDetailKey = k;
		const g = bomData.find(x => x.designatorList.join(',') === k);
		if (!g)
			return;
		const mr = matchResults[k];
		const best = mr?.bestMatch;
		const boundDevice = getBoundDevice(g);
		const pendingDevice = getPendingSchematicDevice(g);
		const schematicDevice = pendingDevice || boundDevice;

		detailPanel.classList.remove('collapsed');
		hide(panelEmpty);
		show(panelContent);

		let h = `<div class="panel-header-fixed">
			<div style="display:flex;justify-content:space-between;align-items:center;">
				<b>📋 ${escapeHtml(g.designatorStr)}</b>
				<button onclick="window.__app.closeDetail()" class="btn-icon">✕</button>
			</div>
		</div>`;

		// 只显示封装列和匹配依据列
		const displayCols = [];
		for (const col of matchColumns) {
			if (!displayCols.includes(col))
				displayCols.push(col);
		}

		if (displayCols.length) {
			h += `<div style="margin-bottom:12px;"><b>${i18n('匹配依据数据')}</b></div>`;
			for (const col of displayCols) {
				const val = g._raw[col] || '';
				h += `<div style="display:flex;justify-content:space-between;padding:4px 0;"><span style="color:var(--text-muted);">${escapeHtml(getBomColumnLabel(col))}</span><span>${escapeHtml(val || '-')}</span></div>`;
			}
		}

		// 图片样式
		const imgStyle = 'max-width:100%;max-height:100%;object-fit:contain;cursor:pointer;border-radius:4px;';
		const cellStyle = 'flex:1;text-align:center;min-width:0;';
		const imgBoxStyle = 'height:80px;display:flex;align-items:center;justify-content:center;background:var(--surface-alt);border-radius:6px;padding:4px;cursor:pointer;transition:border-color 0.2s;border:1px solid var(--border-light);';

		if (schematicDevice) {
			const title = pendingDevice ? '原理图器件' : '当前绑定器件';
			h += `<div style="margin-top:16px;display:flex;align-items:center;gap:8px;"><b>${i18n(title)}</b><button class="btn-icon" title="${i18n('重新加载图片')}" onclick="window.__app.reloadRenderImages('schematic')" style="font-size:14px;opacity:0.6;">🔄</button></div>`;
			h += `<div style="display:flex;gap:8px;margin:8px 0;">`;
			if (schematicDevice.footprintUuid) {
				h += `<div style="${cellStyle}"><div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;">${i18n('封装')}</div><div id="fpRenderBound" style="${imgBoxStyle}" onclick="window.__app.previewRender('fpBound')">${previewStatus('加载预览中...')}</div></div>`;
			}
			h += `<div style="${cellStyle}"><div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;">${i18n('符号')}</div><div id="symRenderBound" style="${imgBoxStyle}" onclick="window.__app.previewRender('symBound')">${previewStatus('加载预览中...')}</div></div>`;
			h += `</div>`;
			h += `<div style="display:flex;justify-content:space-between;padding:3px 0;"><span style="color:var(--text-muted);">${i18n('型号')}</span><span>${escapeHtml(schematicDevice.name || '-')}</span></div>`;
			h += `<div style="display:flex;justify-content:space-between;padding:3px 0;"><span style="color:var(--text-muted);">${i18n('封装')}</span><span>${escapeHtml(schematicDevice.footprintUuid ? schematicDevice.package || '-' : i18n('未关联封装'))}</span></div>`;
			h += `<div style="display:flex;justify-content:space-between;padding:3px 0;"><span style="color:var(--text-muted);">LCSC</span><span>${escapeHtml(schematicDevice.lcsc || '-')}</span></div>`;
		}

		// 最佳匹配器件
		if (best) {
			const aiTag = mr?.aiRecommended ? i18n(' 🤖 AI推荐') : '';
			h += `<div style="margin-top:16px;display:flex;align-items:center;gap:8px;"><b>${i18n('最佳匹配器件')}${aiTag}</b><button class="btn-icon" title="${i18n('重新加载图片')}" onclick="window.__app.reloadRenderImages('best')" style="font-size:14px;opacity:0.6;">🔄</button></div>`;
			if (mr?.aiReason) {
				h += `<div style="padding:10px 12px;background:var(--bg-success);border:1px solid var(--bg-success-border);border-radius:8px;margin:8px 0;font-size:12px;color:var(--text-success);">
					<b>${i18n('🤖 AI 分析：')}</b>${mr.aiReason}
				</div>`;
			}
			h += `<div style="display:flex;gap:8px;margin:8px 0;">`;
			const productImageUrl = sanitizeImageUrl(best.imageUrl);
			if (productImageUrl) {
				h += `<div style="${cellStyle}"><div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;">${i18n('产品图')}</div><div style="${imgBoxStyle}" onclick="window.__app.previewImage('${escapeAttr(productImageUrl)}','${escapeAttr(i18n('产品图'))}')"><img src="${escapeAttr(productImageUrl)}" style="${imgStyle}" onerror="this.parentElement.innerHTML='<span style=\\'color:var(--text-muted);font-size:11px\\'>${i18n('无图片')}</span>'"></div></div>`;
			}
			h += `<div style="${cellStyle}"><div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;">${i18n('封装')}</div><div id="fpRender" style="${imgBoxStyle}" onclick="window.__app.previewRender('fp')">${previewStatus('加载预览中...')}</div></div>`;
			h += `<div style="${cellStyle}"><div style="font-size:11px;color:var(--text-muted);margin-bottom:4px;">${i18n('符号')}</div><div id="symRender" style="${imgBoxStyle}" onclick="window.__app.previewRender('sym')">${previewStatus('加载预览中...')}</div></div>`;
			h += `</div>`;
			const valKeywords = ['value', 'name', i18n('元件名称'), 'marking code', i18n('型号'), 'comment'];
			let bomValue = '';
			for (const col of matchColumns) {
				if (valKeywords.some(k => col.toLowerCase().includes(k))) {
					bomValue = String(g._raw[col] || '');
					if (bomValue)
						break;
				}
			}
			if (!bomValue)
				bomValue = g.value || '';
			const fields = [
				['Value', bomValue || '-'],
				[i18n('型号'), best.name || best.mpn],
				[i18n('封装'), best.package || best.pkg, 'bestFootprintName'],
				[i18n('制造商'), best.manufacturer || '-'],
				['LCSC', best.lcsc || '-'],
				[i18n('描述'), best.description || '-'],
			];
			h += fields.map(([key, val, id]) => `<div style="display:flex;justify-content:space-between;padding:3px 0;"><span style="color:var(--text-muted);">${escapeHtml(key)}</span><span${id ? ` id="${id}"` : ''}>${escapeHtml(val || '-')}</span></div>`).join('');
			h += `<button class="btn btn-success" style="width:100%;margin-top:12px;" onclick="window.__app.bindGroup('${k}')">${i18n('绑定该器件')}</button>`;
		}

		if (!boundDevice && !best) {
			h += `<div style="text-align:center;padding:20px;color:var(--text-muted);">${i18n('暂无匹配器件')}</div>`;
		}

		// 人工搜索按钮
		h += `<button class="btn btn-outline" style="width:100%;margin-top:8px;" onclick="window.__app.manualMatch('${escapeAttr(k)}')">${i18n('人工搜索')}</button>`;
		h += `<button class="btn btn-outline" style="width:100%;margin-top:8px;" onclick="window.__app.locateGroup('${escapeAttr(k)}')">${i18n('定位原理图器件')}</button>`;

		if (boundDevice) {
			h += `<button class="btn btn-outline" style="width:100%;margin-top:8px;color:var(--danger);" onclick="window.__app.unbindGroup('${k}')">${i18n('解除绑定')}</button>`;
		}

		// 更多匹配结果（包含最佳匹配）
		const candidates = mr?.candidates || [];
		if (candidates.length > 0) {
			const currentIdx = selectedCandidateIdx[k] ?? 0;
			h += `<div style="margin-top:16px;"><b>${i18n('更多匹配结果')}</b></div>`;
			h += `<div style="max-height:300px;overflow-y:auto;">`;
			candidates.slice(0, 20).forEach((c, idx) => {
				const dev = c.device;
				const score = c.score;
				const isSelected = idx === currentIdx;
				const isBest = idx === 0;
				const scoreClass = score >= 95 ? 'badge-success' : score >= 60 ? 'badge-warning' : 'badge-neutral';
				h += `<div class="candidate-item" onclick="window.__app.selectCandidate('${k}', ${idx})" style="display:flex;align-items:center;gap:12px;padding:8px 12px;${isSelected ? 'border:2px solid var(--primary);' : ''}">
					<span class="badge ${scoreClass}" style="min-width:50px;text-align:center;">${score}%</span>
					<div style="flex:1;min-width:0;">
						<div style="font-weight:500;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(dev.name || '-')} ${isBest ? `<span class="badge badge-success">${i18n('最佳')}</span>` : ''}</div>
						<div style="font-size:11px;color:var(--text-muted);">${escapeHtml(dev.package || '-')} | ${escapeHtml(dev.manufacturer || '-')}</div>
					</div>
					<button class="btn btn-outline btn-xs">${i18n('选择')}</button>
				</div>`;
			});
			h += `</div>`;
		}

		// 通过封装库匹配按钮
		h += `<button class="btn btn-outline" style="width:100%;margin-top:12px;" onclick="window.__app.matchFootprintOnly('${k}')">${i18n('通过封装库匹配')}</button>`;

		panelContent.innerHTML = h;

		if (best) {
			loadDevicePreviews(best, 'fpRender', 'symRender', 120, 80, {
				originalFootprintName: g._raw['Origin Footprint'],
				keepFootprint: bindOptions.keepFootprint && !mr.footprintOnly && !best._footprintOnly,
				keepSymbol: bindOptions.keepSymbol,
				instance: schematicDevice,
				nameElement: document.getElementById('bestFootprintName'),
			});
		}
		if (schematicDevice)
			loadDevicePreviews(schematicDevice, 'fpRenderBound', 'symRenderBound', 120, 80);
	}

	function previewStatus(message) {
		return `<span style="color:var(--text-muted);font-size:11px;">${escapeHtml(i18n(message))}</span>`;
	}

	function showPreviewThumbnail(element, imageUrl, status, width, height) {
		if (!element)
			return;
		const url = sanitizeImageUrl(imageUrl);
		element.innerHTML = url
			? `<img src="${escapeAttr(url)}" style="max-width:${width}px;max-height:${height}px;object-fit:contain;">`
			: previewStatus(status);
	}

	async function loadDevicePreviews(device, footprintId, symbolId, width, height, bindingContext) {
		const footprint = document.getElementById(footprintId);
		const symbol = document.getElementById(symbolId);
		const images = await fetchRenderImages(device, bindingContext).catch(() => ({}));
		if (bindingContext?.nameElement && images.footprintName) {
			bindingContext.nameElement.textContent = images.bindingFootprint
				? i18n('${1}（绑定时使用）', images.footprintName)
				: images.footprintName;
		}
		const symbolStatus = device._footprintOnly && !device._schematicInstance ? '仅匹配封装' : '无预览';
		showPreviewThumbnail(symbol, images.symbolUrl, symbolStatus, width, height);
		const footprintStatus = images.footprintUuid === ''
			? '未关联封装'
			: device._schematicInstance || images.bindingFootprint ? '封装预览图读取失败' : '暂无封装预览图';
		showPreviewThumbnail(footprint, images.footprintUrl, footprintStatus, width, height);
	}

	function closeDetail() {
		detailPanel.classList.add('collapsed');
		hide(panelContent);
		show(panelEmpty);
	}

	/** 重新加载渲染图（清除缓存并刷新详情面板） */
	function reloadRenderImages(type) {
		if (!currentDetailKey)
			return;
		// 清除 renderImageCache 中的相关条目
		const g = bomData.find(x => x.designatorList.join(',') === currentDetailKey);
		if (!g)
			return;
		const mr = matchResults[currentDetailKey];
		const best = mr?.bestMatch;
		const schematicDevice = getPendingSchematicDevice(g) || getBoundDevice(g);

		const devices = [];
		if (type === 'schematic' && schematicDevice) {
			devices.push(schematicDevice);
		}
		else if (type === 'best' && best) {
			devices.push(best);
		}
		else {
			if (schematicDevice)
				devices.push(schematicDevice);
			if (best)
				devices.push(best);
		}

		for (const dev of devices) {
			const ids = [dev.symbolUuid, dev.symbolLibraryUuid, dev.footprintUuid, dev.footprintLibraryUuid].filter(Boolean);
			for (const key of renderImageCache.keys()) {
				if (ids.some(id => key.includes(id)))
					renderImageCache.delete(key);
			}
		}
		previewDeviceCache.clear();
		viewDetail(currentDetailKey);
	}

	/** 点击放大预览图片 */
	function previewImage(url, title) {
		url = sanitizeImageUrl(url);
		if (!url)
			return;
		openPreviewModal(`<img src="${url}" style="max-width:100%;max-height:100%;object-fit:contain;" onerror="this.parentElement.innerHTML='<span style=\\'color:var(--text-muted)\\'>${i18n('无图片')}</span>'">`, title || i18n('产品图'));
	}

	function previewRender(type) {
		const idMap = { fp: 'fpRender', sym: 'symRender', fpBound: 'fpRenderBound', symBound: 'symRenderBound' };
		const container = document.getElementById(idMap[type]);
		const title = type === 'fp' || type === 'fpBound' ? i18n('封装') : i18n('符号');
		const img = container?.querySelector('img');
		if (img)
			previewImage(img.getAttribute('src'), title);
	}

	/** 统一预览弹窗（支持滚轮缩放 + 拖拽平移） */
	function openPreviewModal(innerHtml, title) {
		modalContainer.innerHTML = `<div class="preview-overlay" id="previewOverlay">
			<div class="preview-toolbar">
				<span class="preview-title">${title}</span>
				<span class="preview-hint">${i18n('滚轮缩放 · 拖拽平移')}</span>
				<button class="btn-icon" style="color:#fff;font-size:18px;" onclick="document.getElementById('previewOverlay').remove()">✕</button>
			</div>
			<div class="preview-viewport" id="previewViewport">
				<div class="preview-content" id="previewContent">${innerHtml}</div>
			</div>
		</div>`;
		initPreviewInteraction();
	}

	/** 初始化预览交互（滚轮缩放，以鼠标位置为中心） */
	function initPreviewInteraction() {
		const viewport = document.getElementById('previewViewport');
		const content = document.getElementById('previewContent');
		if (!viewport || !content)
			return;

		let scale = 1;
		let originX = 50; // 百分比
		let originY = 50;

		function updateTransform() {
			content.style.transformOrigin = `${originX}% ${originY}%`;
			content.style.transform = `scale(${scale})`;
		}

		// 滚轮缩放（以鼠标位置为中心）
		viewport.addEventListener('wheel', (e) => {
			e.preventDefault();
			const rect = viewport.getBoundingClientRect();
			// 鼠标在视口中的百分比位置
			originX = ((e.clientX - rect.left) / rect.width) * 100;
			originY = ((e.clientY - rect.top) / rect.height) * 100;
			const delta = e.deltaY > 0 ? 0.9 : 1.1;
			scale = Math.max(0.1, Math.min(20, scale * delta));
			updateTransform();
		}, { passive: false });

		// 双击重置
		viewport.addEventListener('dblclick', () => {
			scale = 1;
			originX = 50;
			originY = 50;
			updateTransform();
		});
	}

	// ============ 绑定操作 ============

	/** 从更多匹配结果中选择一个候选器件 */
	function selectCandidate(k, idx) {
		const mr = matchResults[k];
		if (!mr?.candidates?.[idx])
			return;
		const selected = mr.candidates[idx];
		// 更新最佳匹配
		mr.bestMatch = selected.device;
		mr.matchScore = selected.score;
		// 记录选中的候选索引
		selectedCandidateIdx[k] = idx;
		// 刷新详情面板
		viewDetail(k);
		// 刷新表格
		renderTable(searchInput.value);
		showToast(i18n('已选择 ${1}（匹配度 ${2}%）', selected.device.name, selected.score), 'info');
	}

	/**
	 * 通过封装库匹配
	 * 弹出搜索框弹窗，用户输入关键词搜索封装
	 */
	async function matchFootprintOnly(k) {
		const g = bomData.find(x => x.designatorList.join(',') === k);
		if (!g)
			return;

		// 获取默认搜索关键词
		let defaultKeyword = '';
		const mr = matchResults[k];
		if (mr?.bestMatch?.name) {
			defaultKeyword = mr.bestMatch.name;
		}
		if (!defaultKeyword) {
			defaultKeyword = String(g.pkg || '').trim() || String(g._raw['Origin Footprint'] || '').trim();
		}

		// 显示搜索框弹窗
		modalContainer.innerHTML = `<div class="modal-overlay" id="fpMatchOverlay">
			<div class="modal" style="width:700px;">
				<div class="modal-header">
					<h3>${i18n('🔍 封装库匹配 - ${1}', g.designatorStr)}</h3>
					<button class="btn-icon" onclick="this.closest('.modal-overlay').remove()">✕</button>
				</div>
				<div class="modal-body">
					<div style="display:flex;gap:8px;margin-bottom:16px;">
						<input type="text" id="fpSearchInput" class="search-input" placeholder="${i18n('输入封装关键词搜索...')}" style="flex:1;" value="${escapeAttr(defaultKeyword)}">
						<button class="btn btn-primary btn-sm" onclick="window.__app.doFootprintSearch('${k}')">${i18n('搜索')}</button>
					</div>
					<div id="fpSearchResults">
						<div style="text-align:center;padding:20px;color:var(--text-muted);">${i18n('输入关键词搜索封装库')}</div>
					</div>
				</div>
			</div>
		</div>`;

		// 自动搜索
		if (defaultKeyword) {
			doFootprintSearch(k);
		}
	}

	/**
	 * 执行封装搜索
	 */
	async function doFootprintSearch(k) {
		const keyword = document.getElementById('fpSearchInput')?.value?.trim();
		const libraryUuid = selectedLibraryUuid;
		if (!keyword) {
			showToast(i18n('请输入封装关键词'), 'error');
			return;
		}

		const resultsDiv = document.getElementById('fpSearchResults');
		if (!resultsDiv)
			return;

		resultsDiv.innerHTML = `<div style="text-align:center;padding:20px;color:var(--text-muted);">${i18n('搜索中...')}</div>`;

		try {
			const fpResults = await eda.lib_Footprint.search(keyword, libraryUuid || undefined);
			if (!fpResults || !fpResults.length) {
				resultsDiv.innerHTML = `<div style="text-align:center;padding:20px;color:var(--text-muted);">${i18n('未找到匹配的封装')}</div>`;
				return;
			}

			// 构建封装列表（带渲染图）
			const fpList = [];
			for (let i = 0; i < Math.min(10, fpResults.length); i++) {
				const fp = fpResults[i];
				const scope = libraryUuid === 'project' ? libraryUuid : fp.libraryUuid;
				const renderUrl = await tryGetRenderImage('footprint', fp.uuid, scope);
				fpList.push({
					name: fp.name,
					uuid: fp.uuid,
					libraryUuid: scope,
					description: fp.description || '',
					renderUrl,
				});
			}

			// 显示结果
			let html = `<div style="font-size:12px;color:var(--text-muted);margin-bottom:8px;">${i18n('找到 ${1} 个匹配封装', fpResults.length)}</div>`;
			fpList.forEach((fp, idx) => {
				const isBest = idx === 0;
				html += `<div class="candidate-item" onclick="window.__app.selectFootprint('${k}', ${idx})" style="display:flex;align-items:center;gap:16px;padding:12px;${isBest ? 'border:2px solid var(--primary);' : ''}">
					<div data-footprint-preview="${idx}" style="min-width:100px;text-align:center;"></div>
					<div style="flex:1;min-width:0;">
						<div style="font-weight:500;font-size:14px;">${fp.name}</div>
						<div style="font-size:11px;color:var(--text-muted);margin-top:4px;">${fp.description || '-'}</div>
					</div>
					${isBest ? `<span class="badge badge-success">${i18n('最佳')}</span>` : ''}
					<button class="btn btn-success btn-xs">${i18n('绑定')}</button>
				</div>`;
			});

			resultsDiv.innerHTML = html;
			fpList.forEach((fp, idx) => {
				const thumbnail = resultsDiv.querySelector(`[data-footprint-preview="${idx}"]`);
				showPreviewThumbnail(thumbnail, fp.renderUrl, '暂无封装预览图', 90, 60);
			});
			window.__fpMatchResults = fpList;
		}
		catch (err) {
			console.error(PLUGIN_TAG, 'Footprint search failed', err);
			resultsDiv.innerHTML = `<div style="text-align:center;padding:20px;color:var(--danger);">${i18n('搜索失败')}</div>`;
		}
	}

	/** 从封装匹配结果中选择一个封装 */
	function selectFootprint(k, idx) {
		const fp = window.__fpMatchResults?.[idx];
		if (!fp)
			return;
		document.getElementById('fpMatchOverlay')?.remove();
		// 构建设备信息并直接绑定
		const deviceInfo = normalizeFootprintMatch(fp);
		bindGroup(k, deviceInfo);
	}

	async function bindGroup(k, deviceInfoOverride) {
		const g = bomData.find(x => x.designatorList.join(',') === k);
		if (!g)
			return;
		const mr = matchResults[k];
		const device = deviceInfoOverride || mr?.bestMatch;
		if (!device) {
			showToast(i18n('无可用匹配器件'), 'error');
			return;
		}

		showToast(i18n('正在绑定 ${1}...', g.designatorStr), 'info');

		// 封装降级结果：只有封装数据，强制保留符号
		const footprintOnlyBinding = mr?.footprintOnly === true || device?._footprintOnly === true;

		// 显示进度条
		const progressBar = $('#progressBar');
		const progressFill = $('#progressFill');
		const progressText = $('#progressText');
		if (progressBar)
			show(progressBar);

		let successCount = 0;
		const total = g.designatorList.length;
		for (let i = 0; i < total; i++) {
			const d = g.designatorList[i];
			// 更新进度
			const pct = Math.round((i / total) * 100);
			if (progressFill)
				progressFill.style.width = `${pct}%`;
			if (progressText)
				progressText.textContent = i18n('绑定中 ${1}/${2}', i + 1, total);

			const primitiveId = g._primitiveIds[d] || designatorToPrimitiveId[d];
			if (!primitiveId) {
				console.warn(PLUGIN_TAG, 'No primitiveId for', d);
				continue;
			}
			const result = await queueEditorTask(() => bindComponent(primitiveId, device, { footprintOnly: footprintOnlyBinding }));
			if (result) {
				g._primitiveIds[d] = result.newPrimitiveId;
				designatorToPrimitiveId[d] = result.newPrimitiveId;
				// 保存绑定信息和原始器件信息（用于解绑时还原）
				bindStatus[d] = {
					bound: true,
					deviceInfo: { ...device, ...result.deviceInfo },
					originalInfo: result.saved,
					newPrimitiveId: result.newPrimitiveId,
				};
				successCount++;
			}
		}

		// 完成进度
		if (progressFill)
			progressFill.style.width = '100%';
		if (progressText)
			progressText.textContent = i18n('绑定完成');
		setTimeout(() => {
			if (progressBar)
				hide(progressBar);
		}, 1500);

		if (successCount > 0) {
			renderTable(searchInput.value);
			viewDetail(k);
			showToast(i18n('✅ 已绑定 ${1}/${2} 个器件', successCount, g.designatorList.length), 'success');
		}
		else {
			showToast(i18n('绑定失败，请查看控制台日志'), 'error');
		}
	}

	async function unbindGroup(k) {
		const g = bomData.find(x => x.designatorList.join(',') === k);
		if (!g)
			return;

		showToast(i18n('正在还原器件...'), 'info');

		// 显示进度条
		const progressBar = $('#progressBar');
		const progressFill = $('#progressFill');
		const progressText = $('#progressText');
		if (progressBar)
			show(progressBar);

		let restoreCount = 0;
		const total = g.designatorList.length;
		for (let i = 0; i < total; i++) {
			const d = g.designatorList[i];
			// 更新进度
			const pct = Math.round((i / total) * 100);
			if (progressFill)
				progressFill.style.width = `${pct}%`;
			if (progressText)
				progressText.textContent = i18n('解绑中 ${1}/${2}', i + 1, total);
			const status = bindStatus[d];
			if (!status?.bound || !status.originalInfo) {
				bindStatus[d] = { bound: false, deviceInfo: null };
				continue;
			}

			const saved = status.originalInfo;
			const currentPid = status.newPrimitiveId;

			try {
				await activatePrimitiveDocument(currentPid);
				if (saved.modifiedInPlace) {
					if (await restoreComponentInPlace(currentPid, saved)) {
						bindStatus[d] = { bound: false, deviceInfo: null };
						restoreCount++;
						const restored = await eda.sch_PrimitiveComponent.get(currentPid).catch(() => null);
						if (restored)
							schematicDevices.set(d, getSchematicDeviceInfo(restored));
					}
					continue;
				}
				await clearNoConnectedPins(currentPid);
				const restoredComp = await restoreSavedComponent(saved, true);
				if (!restoredComp)
					continue;
				const restoredPrimitiveId = getPrimitiveIdOf(restoredComp);
				if (!restoredPrimitiveId)
					continue;
				const deleted = currentPid && await eda.sch_PrimitiveComponent.delete(currentPid);
				if (!deleted) {
					await eda.sch_PrimitiveComponent.delete(restoredPrimitiveId);
					continue;
				}
				const finalized = await eda.sch_PrimitiveComponent.modify(restoredPrimitiveId, {
					designator: saved.designator || null,
					name: saved.name || null,
					uniqueId: saved.uniqueId || null,
				});
				if (!finalized) {
					console.error(PLUGIN_TAG, 'Failed to finalize restored component:', restoredPrimitiveId);
					continue;
				}
				const documentUuid = primitiveIdToDocumentUuid[currentPid];
				if (documentUuid)
					primitiveIdToDocumentUuid[restoredPrimitiveId] = documentUuid;
				g._primitiveIds[d] = restoredPrimitiveId;
				designatorToPrimitiveId[d] = restoredPrimitiveId;
				bindStatus[d] = { bound: false, deviceInfo: null };
				restoreCount++;
				schematicDevices.set(d, getSchematicDeviceInfo(finalized));
			}
			catch (err) {
				console.error(PLUGIN_TAG, 'Restore component failed for', d, err);
			}
		}

		// 完成进度
		if (progressFill)
			progressFill.style.width = '100%';
		if (progressText)
			progressText.textContent = i18n('解绑完成');
		setTimeout(() => {
			if (progressBar)
				hide(progressBar);
		}, 1500);

		renderTable(searchInput.value);
		if (!detailPanel.classList.contains('collapsed'))
			viewDetail(k);
		showToast(i18n('已还原 ${1} 个器件', restoreCount), 'info');
	}

	async function batchBind() {
		const toBind = [...selectedDesignators].filter(d => !bindStatus[d]?.bound);
		if (!toBind.length) {
			showToast(i18n('没有待绑定的选中器件'), 'error');
			return;
		}

		showToast(i18n('正在批量绑定 ${1} 个器件...', toBind.length), 'info');

		// 显示进度条
		const progressBar = $('#progressBar');
		const progressFill = $('#progressFill');
		const progressText = $('#progressText');
		if (progressBar)
			show(progressBar);

		let count = 0;
		const total = toBind.length;
		for (let i = 0; i < total; i++) {
			const d = toBind[i];
			// 更新进度
			const pct = Math.round((i / total) * 100);
			if (progressFill)
				progressFill.style.width = `${pct}%`;
			if (progressText)
				progressText.textContent = i18n('批量绑定 ${1}/${2}', i + 1, total);

			const g = bomData.find(x => x.designatorList.includes(d));
			if (!g)
				continue;
			const mr = matchResults[g.designatorList.join(',')];
			if (!mr?.bestMatch)
				continue;
			const primitiveId = g._primitiveIds[d] || designatorToPrimitiveId[d];
			if (!primitiveId)
				continue;
			const result = await queueEditorTask(() => bindComponent(primitiveId, mr.bestMatch, { footprintOnly: mr.footprintOnly }));
			if (result) {
				g._primitiveIds[d] = result.newPrimitiveId;
				designatorToPrimitiveId[d] = result.newPrimitiveId;
				bindStatus[d] = {
					bound: true,
					deviceInfo: { ...mr.bestMatch, ...result.deviceInfo },
					originalInfo: result.saved,
					newPrimitiveId: result.newPrimitiveId,
				};
				count++;
			}
		}

		// 完成进度
		if (progressFill)
			progressFill.style.width = '100%';
		if (progressText)
			progressText.textContent = i18n('批量绑定完成');
		setTimeout(() => {
			if (progressBar)
				hide(progressBar);
		}, 1500);

		renderTable(searchInput.value);
		if (count > 0) {
			if (currentDetailKey && !detailPanel.classList.contains('collapsed'))
				viewDetail(currentDetailKey);
			showToast(i18n('✅ 批量绑定完成 ${1}/${2}', count, toBind.length), 'success');
		}
		else
			showToast(i18n('绑定失败，请查看控制台日志'), 'error');
	}

	// ============ 手动匹配 / 编辑 ============

	function manualMatch(k) {
		currentEditingKey = k;
		const g = bomData.find(x => x.designatorList.join(',') === k);
		if (!g)
			return;
		const keyword = g.mpn || g.pkg || '';

		modalContainer.innerHTML = `<div class="modal-overlay" id="manualOverlay">
			<div class="modal" style="width:700px;">
				<div class="modal-header">
					<h3>${i18n('🔍 人工搜索器件 - ${1}', g.designatorStr)}</h3>
					<button class="btn-icon" onclick="this.closest('.modal-overlay').remove()">✕</button>
				</div>
				<div class="modal-body">
					<div class="pkg-search-row" style="margin-bottom:12px;">
						<input type="text" class="search-input" id="manualSearch" value="${keyword}" placeholder="${i18n('输入型号/关键词搜索...')}" style="width:100%;">
						<button class="btn btn-primary btn-sm" onclick="window.__app.doManualSearch()">${i18n('搜索')}</button>
					</div>
					<div id="manualList">
						<div style="text-align:center;padding:20px;color:var(--text-muted);">${i18n('输入关键词搜索器件库')}</div>
					</div>
				</div>
				<div class="modal-footer">
					<button class="btn btn-outline btn-sm" onclick="this.closest('.modal-overlay').remove()">${i18n('关闭')}</button>
				</div>
			</div>
		</div>`;

		// 自动搜索
		if (keyword)
			doManualSearch();
	}

	async function doManualSearch() {
		const keyword = document.getElementById('manualSearch').value.trim();
		const list = document.getElementById('manualList');
		if (!keyword) {
			list.innerHTML = `<div style="text-align:center;padding:20px;color:var(--text-muted);">${i18n('请输入关键词')}</div>`;
			return;
		}
		list.innerHTML = `<div style="text-align:center;padding:20px;color:var(--text-muted);">${i18n('搜索中...')}</div>`;

		const results = await searchDevice(keyword);
		if (!results.length) {
			list.innerHTML = `<div style="text-align:center;padding:20px;color:var(--text-muted);">${i18n('未找到匹配器件')}</div>`;
			return;
		}

		// 先显示基础信息，异步加载图片
		const sliced = results.slice(0, 20);
		let html = '';
		for (let i = 0; i < sliced.length; i++) {
			const d = sliced[i];
			const imgHtml = d.imageUrl
				? `<img src="${d.imageUrl}" style="max-width:70px;max-height:50px;object-fit:contain;" onerror="this.style.display='none'">`
				: `<div style="width:70px;height:50px;background:var(--bg-image);border-radius:4px;display:flex;align-items:center;justify-content:center;color:var(--text-muted);font-size:10px;">${i18n('无图片')}</div>`;
			const descText = d.description ? `${d.description.substring(0, 50)}...` : '-';
			html += `<div class="candidate-item" onclick="window.__app.selectManualDevice(${i})" data-idx="${i}" style="display:flex;align-items:center;gap:12px;padding:12px;">
					<div class="manual-device-img" id="manualImg${i}" style="min-width:80px;text-align:center;">${imgHtml}</div>
					<div class="manual-fp-render" id="manualFp${i}" style="min-width:60px;text-align:center;">${previewStatus('加载预览中...')}</div>
					<div class="manual-sym-render" id="manualSym${i}" style="min-width:50px;text-align:center;">${previewStatus('加载预览中...')}</div>
					<div style="flex:1;min-width:0;">
						<div style="font-weight:600;font-size:13px;">${d.name || '-'}</div>
						<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">${i18n('封装: ${1} | 制造商: ${2}', d.package || '-', d.manufacturer || '-')}</div>
						<div style="font-size:11px;color:var(--text-muted);">LCSC: ${d.lcsc || '-'} | ${descText}</div>
					</div>
					<button class="btn btn-success btn-xs">${i18n('选择')}</button>
				</div>`;
		}
		list.innerHTML = html;

		// 暂存搜索结果供选择使用
		window.__manualResults = results;

		// 异步加载渲染图
		for (let i = 0; i < sliced.length; i++)
			loadDevicePreviews(sliced[i], `manualFp${i}`, `manualSym${i}`, 50, 35);
	}

	function selectManualDevice(idx) {
		const device = window.__manualResults[idx];
		if (!device)
			return;
		document.getElementById('manualOverlay')?.remove();
		// 更新最佳匹配并绑定
		const k = currentEditingKey;
		const mr = matchResults[k];
		if (mr) {
			mr.bestMatch = device;
			mr.matchScore = 100;
		}
		bindGroup(k, device);
	}

	function editOrBind(k) {
		currentEditingKey = k;
		const g = bomData.find(x => x.designatorList.join(',') === k);
		if (!g)
			return;
		const mr = matchResults[k];
		const dev = getBoundDevice(g) || mr?.bestMatch || {};

		const deviceFields = {
			name: dev?.name || dev?.mpn || '',
			package: dev?.package || dev?.pkg || '',
			lcsc: dev?.lcsc || '',
			mfr: dev?.mfr || dev?.manufacturer || '',
			desc: dev?.desc || dev?.description || '',
		};

		modalContainer.innerHTML = `<div class="modal-overlay" id="editOverlay">
			<div class="modal" style="width:620px;">
				<div class="modal-header">
					<h3>${i18n('编辑器件参数 - ${1}', g.designatorStr)}</h3>
					<button class="btn-icon" onclick="this.closest('.modal-overlay').remove()">✕</button>
				</div>
				<div class="modal-body">
					${dev?.imageUrl ? `<div style="text-align:center;padding:8px;background:var(--bg-image);border-radius:8px;margin-bottom:12px;"><img src="${dev.imageUrl}" style="max-width:180px;max-height:120px;object-fit:contain;" onerror="this.style.display='none'"></div>` : ''}
					<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
						<div>
							<label style="font-size:11px;color:var(--text-muted);display:block;margin-bottom:4px;">${i18n('型号/名称')}</label>
							<input id="emn" value="${deviceFields.name}" style="width:100%;padding:7px 10px;border:1px solid var(--border);border-radius:4px;font-size:13px;">
						</div>
						<div>
							<label style="font-size:11px;color:var(--text-muted);display:block;margin-bottom:4px;">${i18n('封装')}</label>
							<input id="ep" value="${deviceFields.package}" style="width:100%;padding:7px 10px;border:1px solid var(--border);border-radius:4px;font-size:13px;">
						</div>
						<div>
							<label style="font-size:11px;color:var(--text-muted);display:block;margin-bottom:4px;">${i18n('LCSC编号')}</label>
							<div style="display:flex;gap:4px;">
								<input id="elc" value="${deviceFields.lcsc}" style="flex:1;padding:7px 10px;border:1px solid var(--border);border-radius:4px;font-size:13px;">
								<button class="btn btn-outline btn-sm" onclick="window.__app.loadByLcsc()" title="${i18n('通过C编号检索器件')}">🔍</button>
							</div>
						</div>
						<div>
							<label style="font-size:11px;color:var(--text-muted);display:block;margin-bottom:4px;">${i18n('制造商')}</label>
							<input id="emf" value="${deviceFields.mfr}" style="width:100%;padding:7px 10px;border:1px solid var(--border);border-radius:4px;font-size:13px;">
						</div>
						<div style="grid-column:1/3;">
							<label style="font-size:11px;color:var(--text-muted);display:block;margin-bottom:4px;">${i18n('描述')}</label>
							<input id="ed" value="${deviceFields.desc}" style="width:100%;padding:7px 10px;border:1px solid var(--border);border-radius:4px;font-size:13px;">
						</div>
					</div>
				</div>
				<div class="modal-footer">
					<button class="btn btn-outline" onclick="this.closest('.modal-overlay').remove()">${i18n('取消')}</button>
					<button class="btn btn-primary" id="sbtn">${i18n('保存并绑定')}</button>
				</div>
			</div>
		</div>`;

		document.getElementById('sbtn').onclick = () => {
			const nd = {
				name: document.getElementById('emn').value,
				package: document.getElementById('ep').value,
				lcsc: document.getElementById('elc').value,
				mfr: document.getElementById('emf').value,
				desc: document.getElementById('ed').value,
			};
			document.getElementById('editOverlay').remove();
			bindGroup(k, nd);
		};
	}

	async function loadByLcsc() {
		const lcsc = document.getElementById('elc').value.trim();
		if (!lcsc) {
			showToast(i18n('请输入LCSC编号'), 'error');
			return;
		}
		const device = await getDeviceByLcsc(lcsc);
		if (!device) {
			showToast(i18n('未找到对应C编号的器件'), 'error');
			return;
		}
		document.getElementById('emn').value = device.name || '';
		document.getElementById('ep').value = device.package || '';
		document.getElementById('emf').value = device.mfr || device.manufacturer || '';
		document.getElementById('ed').value = device.desc || device.description || '';
		showToast(i18n('已从LCSC加载器件参数'), 'success');
	}

	// ============ DRC 检查 ============

	async function runDRC() {
		showToast(i18n('正在执行DRC检查...'), 'info');
		const errors = await queueEditorTask(runDrcCheck);
		if (errors === null) {
			showToast(i18n('DRC检查执行失败'), 'error');
			return;
		}

		if (!errors.length) {
			showToast(i18n('✅ DRC检查通过，无错误'), 'success');
			return;
		}

		modalContainer.innerHTML = `<div class="modal-overlay">
			<div class="modal">
				<div class="modal-header">
					<h3>⚠️ ${i18n('DRC检查结果（${1} 项）', errors.length)}</h3>
					<button class="btn-icon" onclick="this.closest('.modal-overlay').remove()">✕</button>
				</div>
				<div class="modal-body">
					${errors
		.map(
			(e, i) => `<div style="background:var(--bg-warning);padding:10px 12px;margin:6px 0;border-radius:6px;font-size:12px;">
								<b>#${i + 1}</b> ${typeof e === 'string' ? e : JSON.stringify(e)}
							</div>`,
		)
		.join('')}
				</div>
				<div class="modal-footer">
					<button class="btn btn-outline btn-sm" onclick="this.closest('.modal-overlay').remove()">${i18n('关闭')}</button>
				</div>
			</div>
		</div>`;
	}

	// ============ 多列匹配选择 ============

	// ============ 选择操作 ============

	function toggleGroupSelect(k) {
		const g = bomData.find(x => x.designatorList.join(',') === k);
		if (!g)
			return;
		const allSelected = g.designatorList.every(d => selectedDesignators.has(d));
		g.designatorList.forEach((d) => {
			if (allSelected)
				selectedDesignators.delete(d);
			else selectedDesignators.add(d);
		});
		renderTable(searchInput.value);
	}

	function toggleSelectAll() {
		const all = bomData.flatMap(g => g.designatorList);
		if (all.length && all.every(d => selectedDesignators.has(d))) {
			all.forEach(d => selectedDesignators.delete(d));
		}
		else {
			all.forEach(d => selectedDesignators.add(d));
		}
		// 同步表头复选框状态
		const headerCb = document.getElementById('selectAllCheckbox');
		if (headerCb) {
			headerCb.checked = all.length > 0 && all.every(d => selectedDesignators.has(d));
		}
		renderTable(searchInput.value);
	}

	function toggleDesignatorExpand(k) {
		if (expandedDesignatorSets.has(k))
			expandedDesignatorSets.delete(k);
		else expandedDesignatorSets.add(k);
		renderTable(searchInput.value);
	}

	function onGroupClick(e, k) {
		if (!e.target.closest('button') && !e.target.closest('.checkbox-custom')) {
			viewDetail(k);
		}
	}

	// ============ 缩放 ============

	function updateZoom() {
		const v = document.getElementById('zoomSlider').value;
		document.getElementById('zoomValue').textContent = `${v}%`;
		const scale = v / 100;
		tableWrapper.style.transform = `scale(${scale})`;
		tableWrapper.style.width = `${100 / scale}%`;
	}

	// ============ 导出 ============

	function exportResult() {
		const boundDesignators = Object.keys(bindStatus).filter(d => bindStatus[d]?.bound);
		if (!boundDesignators.length) {
			showToast(i18n('没有已绑定的器件'), 'error');
			return;
		}

		const deviceKeys = ['name', 'package', 'lcsc', 'mfr', 'desc'];
		const allCols = [i18n('设计位号'), ...bomColumns, ...deviceKeys.map(k => `绑定-${k}`)];
		const defaultSelected = [i18n('设计位号'), ...bomColumns.filter(c => !c.startsWith('_')), `绑定-name`, `绑定-package`, `绑定-lcsc`];

		modalContainer.innerHTML = `<div class="modal-overlay">
			<div class="modal" style="width:650px;">
				<div class="modal-header">
					<h3>${i18n('自定义导出列')}</h3>
					<button class="btn-icon" onclick="this.closest('.modal-overlay').remove()">✕</button>
				</div>
				<div class="modal-body">
					<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
						${allCols
		.map(
			c => `<label style="padding:6px 8px;font-size:13px;"><input type="checkbox" value="${c}" ${defaultSelected.includes(c) ? 'checked' : ''}> ${c}</label>`,
		)
		.join('')}
					</div>
				</div>
				<div class="modal-footer">
					<button class="btn btn-outline" onclick="this.closest('.modal-overlay').remove()">${i18n('取消')}</button>
					<button class="btn btn-primary" id="deb">${i18n('导出')}</button>
				</div>
			</div>
		</div>`;

		document.getElementById('deb').onclick = () => {
			const selectedCols = [...document.querySelectorAll('#modalContainer input:checked')].map(cb => cb.value);
			if (!selectedCols.length) {
				showToast(i18n('请至少选一列'), 'error');
				return;
			}

			const rows = boundDesignators.map((des) => {
				const g = bomData.find(x => x.designatorList.includes(des));
				const raw = g ? g._raw : {};
				const dv = bindStatus[des]?.deviceInfo || {};
				const row = {};
				selectedCols.forEach((c) => {
					if (c === i18n('设计位号'))
						row[c] = g?.designatorLabels?.[des] || des;
					else if (c.startsWith(i18n('绑定-')))
						row[c] = dv[c.substring(3)] ?? '';
					else row[c] = raw[c] ?? '';
				});
				return row;
			});

			// 导出为 CSV（iframe 内无需第三方库）
			const headers = selectedCols;
			const csvLines = [headers.join(',')];
			rows.forEach((r) => {
				csvLines.push(headers.map(h => `"${String(r[h] ?? '').replace(/"/g, '""')}"`).join(','));
			});
			const csv = String.fromCharCode(0xFEFF) + csvLines.join('\n');
			const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
			const url = URL.createObjectURL(blob);
			const a = document.createElement('a');
			a.href = url;
			a.download = i18n('BOM绑定结果.csv');
			a.click();
			URL.revokeObjectURL(url);

			document.querySelector('.modal-overlay').remove();
			showToast(i18n('导出成功'), 'success');
		};
	}

	// ============ 文件上传 ============

	async function processFile(file) {
		try {
			const ext = (file.name || '').split('.').pop().toLowerCase();
			if (!['csv', 'xlsx', 'xls'].includes(ext)) {
				showToast(i18n('不支持的文件格式'), 'error');
				return;
			}

			let headers;
			let dataRows;
			if (ext === 'csv') {
				// 读取字节并自动检测编码（处理 UTF-16LE 等）
				const buf = await file.arrayBuffer();
				const text = decodeBytes(buf);
				const lines = text.split(/\r?\n/).filter(l => l.trim());
				if (lines.length < 2)
					throw new Error('CSV empty');
				const rows2d = lines.map(parseCsvLine);
				const obj = rowsToObjects(rows2d);
				headers = obj.headers;
				dataRows = obj.data;
			}
			else {
				if (typeof JSZip === 'undefined') {
					showToast(i18n('XLSX解析库未加载，请使用CSV格式'), 'error');
					return;
				}
				const data = await file.arrayBuffer();
				const rows2d = await parseXlsxWithJSZip(data);
				const obj = rowsToObjects(rows2d);
				headers = obj.headers;
				dataRows = obj.data;
			}

			if (!dataRows || !dataRows.length)
				throw new Error('BOM empty');

			bomData = groupBomItems(dataRows, headers);
			matchResults = {};
			bindStatus = {};
			schematicDevices.clear();
			selectedDesignators.clear();
			expandedDesignatorSets.clear();
			selectedCandidateIdx = {};

			// 关联原理图器件：按位号匹配 primitiveId（用于绑定）
			await fetchSchematicPrimitiveIds();

			showUI();
			showToast(i18n('已加载 ${1} 组器件，点击匹配按钮开始匹配', bomData.length), 'info');
		}
		catch (e) {
			console.error(PLUGIN_TAG, 'Process file failed', e);
			showToast(i18n('处理失败: ${1}', e.message), 'error');
		}
	}

	function handleFileSelect(e) {
		if (e.target.files[0])
			processFile(e.target.files[0]);
		e.target.value = '';
	}

	function handleDragOver(e) {
		e.preventDefault();
		document.getElementById('uploadZone').classList.add('drag-over');
	}

	function handleDragLeave() {
		document.getElementById('uploadZone').classList.remove('drag-over');
	}

	function handleDrop(e) {
		e.preventDefault();
		document.getElementById('uploadZone').classList.remove('drag-over');
		if (e.dataTransfer.files[0])
			processFile(e.dataTransfer.files[0]);
	}

	// ============ UI 切换 ============

	function showUI() {
		hide(modeCards);
		show(toolbar);
		show(tableContainer);
		closeDetail();
		// 填充匹配列下拉菜单
		updateMatchColumns();
		// 渲染表格
		renderTable();
	}

	function clearAll() {
		bomData = [];
		matchResults = {};
		bindStatus = {};
		schematicDevices.clear();
		selectedDesignators.clear();
		expandedDesignatorSets.clear();
		searchInput.value = '';
		show(modeCards);
		hide(toolbar);
		hide(tableContainer);
		closeDetail();
	}

	/** 切换到模式选择页面 */
	function switchToUpload() {
		show(modeCards);
		hide(toolbar);
		hide(tableContainer);
		closeDetail();
	}

	// ============ 初始化 ============

	async function init() {
		// 绑定 DOM
		modeCards = $('#modeCards');
		toolbar = $('#toolbar');
		tableContainer = $('#tableContainer');
		tableBody = $('#tableBody');
		emptyState = $('#emptyState');
		detailPanel = $('#detailPanel');
		panelEmpty = $('#panelEmpty');
		panelContent = $('#panelContent');
		searchInput = $('#searchInput');
		btnBatchBind = $('#btnBatchBind');
		btnExport = $('#btnExport');
		toastContainer = $('#toastContainer');
		modalContainer = $('#modalContainer');
		tableWrapper = $('#tableWrapper');
		statusText = $('#statusText');

		// 翻译 HTML 中 data-i18n 属性标记的静态文本
		applyI18n();

		// 暴露给 HTML onclick 调用
		window.__app = {
			viewDetail,
			closeDetail,
			previewImage,
			previewRender,
			editOrBind,
			manualMatch,
			bindGroup,
			unbindGroup: k => queueEditorTask(() => unbindGroup(k)),
			filterByStatus,
			batchBind,
			runDRC,
			toggleGroupSelect,
			toggleSelectAll,
			toggleDesignatorExpand,
			onGroupClick,
			updateMatchColumns,
			updateZoom,
			filterTable: () => renderTable(searchInput.value),
			doManualSearch,
			selectManualDevice,
			loadByLcsc,
			handleFileSelect,
			handleDragOver,
			handleDragLeave,
			handleDrop,
			clearAll,
			switchToUpload,
			startFromSchematic,
			matchAll,
			aiMatchAll,
			openSettingsModal,
			saveAndCloseSettings,
			selectCandidate,
			matchFootprintOnly,
			doFootprintSearch,
			selectFootprint,
			openMatchColumnsModal,
			onMatchColChange,
			clearMatchColumns,
			removeMatchColumn,
			exportResult,
			openColumnConfigModal,
			toggleColumn,
			onLibraryChange,
			toggleColumnSort,
			onColumnDragStart,
			onColumnDragOver,
			onColumnDragEnter,
			onColumnDragLeave,
			onColumnDrop,
			onColumnDragEnd,
			addCustomColumn,
			removeCustomColumn,
			reloadRenderImages,
			locateGroup: k => queueEditorTask(() => locateGroup(k)),
			focusGroupRow,
		};
		window.editOrBind = editOrBind;
		window.manualMatch = manualMatch;

		// 初始 UI 状态：显示模式选择卡片
		show(modeCards);
		hide(toolbar);
		hide(tableContainer);
		detailPanel.classList.add('collapsed');
		document.getElementById('zoomSlider').addEventListener('input', updateZoom);
		document.getElementById('librarySelect').addEventListener('focus', () => loadLibraryList().catch(() => {}), { once: true });
		updateZoom();

		// 初始化主题
		await initTheme();

		// 加载列配置
		await loadColumnConfig();

		renderLibrarySelect();

		// 加载 AI 设置
		await loadAISettings();

		try {
			eda.sch_Event.addPrimitiveEventListener('bom-smart-match-cache-invalidation', 'all', () => {
				renderImageCache.clear();
				deviceAssociationCache.clear();
				previewDeviceCache.clear();
				searchCache.clear();
			});
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'Primitive event listener unavailable:', err);
		}
		try {
			if (eda.sch_Event.isEventListenerAlreadyExist?.('bom-smart-match-selection-sync'))
				eda.sch_Event.removeEventListener('bom-smart-match-selection-sync');
			eda.sch_Event.addMouseEventListener('bom-smart-match-selection-sync', 'selected', scheduleSchematicSelectionSync);
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'Selection sync listener unavailable:', err);
		}
	}

	/** 从原理图读取器件数据并显示 */
	/**
	 * 从当前原理图直接读取器件（实时读取，不依赖 sys_Storage）
	 */
	async function startFromSchematic() {
		try {
			showToast(i18n('正在读取原理图器件...'), 'info');
			statusText.innerHTML = `<span class="status-dot connected"></span>${i18n('正在读取原理图器件...')}`;

			// 开启时读取工程内全部原理图，否则只读取当前图页。
			const getAllPages = document.getElementById('getAllPages')?.checked ?? false;
			if (!getAllPages)
				Object.keys(primitiveIdToDocumentUuid).forEach(key => delete primitiveIdToDocumentUuid[key]);
			const components = await queueEditorTask(() => getSchematicComponents(getAllPages));
			if (!components || components.length === 0) {
				showToast(i18n('当前原理图中没有器件'), 'error');
				statusText.innerHTML = `<span class="status-dot disconnected"></span>${i18n('无器件数据')}`;
				return;
			}

			statusText.innerHTML = `<span class="status-dot connected"></span> ${i18n('正在处理 ${1} 个器件', components.length)}...`;

			// 提取器件数据
			const rows = [];
			const preBindStatus = {}; // 记录已绑定的器件
			const sourceDevices = new Map();
			for (const comp of components) {
				const designator = comp.getState_Designator() ?? '';
				const primitiveId = comp.getState_PrimitiveId() ?? '';
				if (!designator.trim() && !primitiveId)
					continue;

				const other = comp.getState_OtherProperty();
				const deviceInfo = getSchematicDeviceInfo(comp, other);

				const effectiveDesig = (designator.trim() && !designator.includes('?'))
					? designator
					: `[${primitiveId}]`;

				const instanceKey = makeInstanceKey(comp.documentUuid || primitiveIdToDocumentUuid[primitiveId], primitiveId);
				sourceDevices.set(instanceKey, deviceInfo);
				const row = {
					'Designator': effectiveDesig,
					'MPN': deviceInfo.name,
					'Component Name': comp.getState_Name() ?? '',
					'Value': '',
					'Footprint': deviceInfo.package,
					'Origin Footprint': '',
					'Symbol': deviceInfo.symbolName,
					'Manufacturer': comp.getState_Manufacturer() ?? '',
					'Manufacturer Part': comp.getState_ManufacturerId() ?? '',
					'Description': '',
					'Supplier': comp.getState_Supplier() ?? '',
					'Supplier Part': comp.getState_SupplierId() ?? '',
					'_primitiveId': primitiveId,
					'_instanceKey': instanceKey,
					'_displayDesignator': effectiveDesig,
					'_documentUuid': comp.documentUuid || primitiveIdToDocumentUuid[primitiveId] || '',
				};

				// 自定义属性也可用于匹配，并为没有专用字段值的旧器件补齐数据。
				for (const [key, value] of Object.entries(other ?? {})) {
					if (!key.startsWith('_') && value != null && (!Object.hasOwn(row, key) || row[key] === ''))
						row[key] = String(value);
				}
				row.Value ||= row['Component Name'];
				row.Description ||= row['LCSC Part Name'] ?? '';

				if (isSchematicDeviceBound(deviceInfo))
					preBindStatus[instanceKey] = { bound: true, deviceInfo };

				rows.push(row);
			}

			// 清空所有状态
			bomData = [];
			matchResults = {};
			bindStatus = {};
			schematicDevices = sourceDevices;
			selectedDesignators.clear();
			expandedDesignatorSets.clear();
			selectedCandidateIdx = {};
			Object.keys(designatorToPrimitiveId).forEach(k => delete designatorToPrimitiveId[k]);
			searchCache.clear();

			// 恢复已绑定状态
			Object.assign(bindStatus, preBindStatus);

			// 分组
			const headers = [...new Set(rows.flatMap(row => Object.keys(row)))];
			bomData = groupBomItems(rows, headers);

			// 构建 实例键 → primitiveId 映射
			for (const row of rows) {
				if (row._primitiveId && row._instanceKey)
					designatorToPrimitiveId[row._instanceKey] = row._primitiveId;
			}

			const count = bomData.length;
			const totalCount = bomData.reduce((n, g) => n + g.designatorList.length, 0);
			statusText.innerHTML = `<span class="status-dot connected"></span> ${i18n('数据来源：原理图器件（${1} 组，${2} 个）', count, totalCount)}`;
			showUI();
			showToast(i18n('已加载 ${1} 组器件，点击匹配按钮开始匹配', count), 'info');
		}
		catch (err) {
			console.error(PLUGIN_TAG, 'startFromSchematic failed', err);
			showToast(i18n('读取原理图器件失败'), 'error');
			statusText.innerHTML = `<span class="status-dot disconnected"></span>${i18n('读取失败')}`;
		}
	}

	/**
	 * 从原理图获取所有器件的 位号→primitiveId 映射
	 * 用于 BOM 上传后关联原理图器件（绑定依赖 primitiveId）
	 */
	async function fetchSchematicPrimitiveIds() {
		try {
			const comps = await queueEditorTask(() => getSchematicComponents(true));
			if (!comps || !comps.length)
				return;

			// 构建位号和 primitiveId 到具体图页实例的映射。
			const desigMap = {};
			const pidMap = {};
			for (const c of comps) {
				const d = c.getState_Designator();
				const pid = c.getState_PrimitiveId();
				if (!pid)
					continue;
				const item = {
					key: makeInstanceKey(c.documentUuid || primitiveIdToDocumentUuid[pid], pid),
					pid,
					documentName: c.documentName || '',
					deviceInfo: getSchematicDeviceInfo(c),
				};
				if (d && !d.includes('?')) {
					desigMap[d] = desigMap[d] || [];
					desigMap[d].push(item);
				}
				pidMap[pid] = item;
			}

			// 同名位号可能存在于不同原理图，将一个 BOM 位号展开为多个实例键。
			for (const g of bomData) {
				const identities = [];
				const labels = {};
				const primitiveIds = {};
				for (const oldIdentity of g.designatorList) {
					const label = g.designatorLabels?.[oldIdentity] || oldIdentity;
					let matches = desigMap[label] || [];
					if (!matches.length && label.startsWith('[') && label.endsWith(']')) {
						const byPid = pidMap[label.slice(1, -1)];
						matches = byPid ? [byPid] : [];
					}
					if (!matches.length) {
						identities.push(oldIdentity);
						labels[oldIdentity] = label;
						continue;
					}
					for (const match of matches) {
						identities.push(match.key);
						labels[match.key] = matches.length > 1 && match.documentName ? `${label} (${match.documentName})` : label;
						primitiveIds[match.key] = match.pid;
						designatorToPrimitiveId[match.key] = match.pid;
						schematicDevices.set(match.key, match.deviceInfo);
						if (isSchematicDeviceBound(match.deviceInfo))
							bindStatus[match.key] = { bound: true, deviceInfo: match.deviceInfo };
					}
				}
				g.designatorList = identities;
				g.designatorLabels = labels;
				g.designatorDisplayList = identities.map(identity => labels[identity] || identity);
				g.designatorStr = g.designatorDisplayList.join(', ');
				g._primitiveIds = primitiveIds;
			}

			const matched = bomData.reduce((n, g) => n + Object.keys(g._primitiveIds).length, 0);
			const total = bomData.reduce((n, g) => n + g.designatorList.length, 0);
			showToast(i18n('已关联原理图器件：${1}/${2} 个匹配', matched, total), 'info');
		}
		catch (err) {
			console.warn(PLUGIN_TAG, 'fetchSchematicPrimitiveIds failed', err);
		}
	}

	// DOM 就绪后初始化
	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', init);
	}
	else {
		init();
	}
})();
