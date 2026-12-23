import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

type Props = {
  open: boolean
  message: string
  confirmLabel: string
  cancelLabel: string
  destructive?: boolean
  onConfirm: () => void
  onCancel: () => void
}

/**
 * In-app confirmation. The macOS webview swallows `window.confirm`, returning
 * false without ever showing a dialog, so every destructive action must ask
 * here instead of through the browser primitive.
 */
export function ConfirmDialog(props: Props) {
  return (
    <Dialog open={props.open} onOpenChange={(open) => { if (!open) props.onCancel() }}>
      <DialogContent className="w-[320px] gap-4 bg-(--glass-base)! p-4" showCloseButton={false} aria-describedby={undefined}>
        <DialogHeader className="sm:text-center">
          <DialogTitle className="text-sm text-balance break-keep wrap-anywhere">{props.message}</DialogTitle>
        </DialogHeader>
        <DialogFooter className="grid grid-cols-2 gap-2">
          <Button variant="secondary" size="sm" onClick={props.onCancel}>
            {props.cancelLabel}
          </Button>
          <Button
            variant={props.destructive ? "destructive" : "default"}
            size="sm"
            onClick={props.onConfirm}
          >
            {props.confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
