import { App, FuzzySuggestModal, Modal, TFile } from 'obsidian';

export class LinkLabelModal extends Modal {
	private initial: string;
	private onSubmit: (label: string) => void;
	private focusTimer: number | null = null;

	constructor(app: App, initial: string, onSubmit: (label: string) => void) {
		super(app);
		this.initial = initial;
		this.onSubmit = onSubmit;
	}

	onOpen() {
		this.titleEl.setText('Connection label');
		const input = this.contentEl.createEl('input', {
			type: 'text',
			attr: { placeholder: 'Optional label (leave empty to remove)', value: this.initial },
		});
		input.style.width = '100%';
		input.style.marginBottom = '12px';
		const row = this.contentEl.createDiv();
		row.style.display = 'flex';
		row.style.justifyContent = 'flex-end';
		row.style.gap = '8px';
		const save = () => {
			this.close();
			this.onSubmit(input.value.trim());
		};
		const cancelBtn = row.createEl('button', { text: 'Cancel' });
		cancelBtn.addEventListener('click', () => this.close());
		const okBtn = row.createEl('button', { cls: 'mod-cta', text: 'Save' });
		okBtn.addEventListener('click', save);
		input.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				save();
			}
		});
		this.focusTimer = window.setTimeout(() => {
			this.focusTimer = null;
			input.focus();
			input.select();
		}, 0);
	}

	onClose() {
		if (this.focusTimer !== null) {
			window.clearTimeout(this.focusTimer);
			this.focusTimer = null;
		}
		this.contentEl.empty();
	}
}

export class EmbedFileModal extends FuzzySuggestModal<TFile> {
	private onChoose: (file: TFile) => void;
	private onDismiss: () => void;

	constructor(app: App, onChoose: (file: TFile) => void, onDismiss: () => void) {
		super(app);
		this.onChoose = onChoose;
		this.onDismiss = onDismiss;
		this.setPlaceholder('Choose a file to embed');
	}

	getItems(): TFile[] {
		return this.app.vault.getFiles();
	}

	getItemText(file: TFile): string {
		return file.path;
	}

	onChooseItem(file: TFile) {
		this.onChoose(file);
	}

	onClose() {
		this.onDismiss();
		super.onClose();
	}
}
