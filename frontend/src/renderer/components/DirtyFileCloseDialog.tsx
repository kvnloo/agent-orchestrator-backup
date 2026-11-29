import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, settingsDialogContentClass, settingsDialogFooterClass } from "./ui/dialog";

export function DirtyFileCloseDialog({ path, onCancel, onDiscard, onSave }: {
	path: string;
	onCancel: () => void;
	onDiscard: () => void;
	onSave: () => Promise<boolean>;
}) {
	const { t } = useTranslation();
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	const savingRef = useRef(false);
	const restoreFocus = useRestoreFocusOnClose(true);
	return <Dialog open onOpenChange={(open) => { if (!open && !savingRef.current) onCancel(); }}>
		<DialogContent className={settingsDialogContentClass} onCloseAutoFocus={restoreFocus}
			onEscapeKeyDown={(event) => { if (savingRef.current) event.preventDefault(); }}
			onInteractOutside={(event) => { if (savingRef.current) event.preventDefault(); }}>
			<div className="flex flex-col gap-1 p-5">
				<DialogTitle>{t("files.closeDirtyTitle")}</DialogTitle>
				<DialogDescription>{t("files.closeDirtyBody", { path })}</DialogDescription>
				{failed ? <p role="alert" className="text-sm text-destructive">{t("files.closeDirtySaveFailed")}</p> : null}
			</div>
			<div className={settingsDialogFooterClass}>
				<Button variant="ghost" disabled={saving} onClick={onCancel}>{t("confirm.cancel")}</Button>
				<Button variant="destructive-ghost" disabled={saving} onClick={onDiscard}>{t("files.discardChanges")}</Button>
				<Button variant="primary" disabled={saving} onClick={async () => {
					if (savingRef.current) return;
					savingRef.current = true;
					setSaving(true);
					setFailed(false);
					try {
						if (!(await onSave())) setFailed(true);
					} catch {
						setFailed(true);
					} finally {
						savingRef.current = false;
						setSaving(false);
					}
				}}>{t("files.saveFile")}</Button>
			</div>
		</DialogContent>
	</Dialog>;
}
