/**
 * AI器件标准化 - 入口文件
 *
 * 主进程：校验文档状态并打开 iframe 匹配界面
 */

const PLUGIN_TAG = '[BomSmartMatch]';

// eslint-disable-next-line unused-imports/no-unused-vars
export function activate(status?: 'onStartupFinished', arg?: string): void {}

/**
 * 打开 BOM 智能封装匹配界面
 * 仅在原理图编辑器中可用
 */
export async function openBomMatcher(): Promise<void> {
	try {
		// Step 1: 确认当前文档为原理图
		const docInfo = await eda.dmt_SelectControl.getCurrentDocumentInfo();
		if (!docInfo || docInfo.documentType !== 1) {
			console.warn(PLUGIN_TAG, 'Not a schematic page, documentType:', docInfo?.documentType);
			await eda.sys_Dialog.showInformationMessage(
				eda.sys_I18n.text('请先打开原理图页面再使用本插件'),
			);
			return;
		}

		// 器件由 iframe 按用户选择实时读取，避免主进程受未加载图页限制。
		await eda.sys_IFrame.openIFrame('/iframe/index.html', 1200, 800, 'bom-smart-match', {
			title: eda.sys_I18n.text('AI器件标准化'),
			maximizeButton: true,
			minimizeButton: true,
		});

		console.warn(PLUGIN_TAG, 'Opened BOM matcher');
	}
	catch (err) {
		console.error(PLUGIN_TAG, 'Failed to open BOM matcher:', err);
		await eda.sys_Dialog.showInformationMessage(
			eda.sys_I18n.text('打开BOM匹配工具失败，请查看控制台日志'),
		);
	}
}
