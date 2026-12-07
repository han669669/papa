import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";

export interface DropdownOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/** The kit's Select reads "" as "nothing picked". This stands in for a real choice whose value is "". */
const EMPTY = "__empty__";

/**
 * One dropdown for the workspace: the kit's Select, given a plain list of choices.
 * Use this, never a browser <select>: the browser draws that list itself and ignores our look.
 */
export function Dropdown({
  value,
  onChange,
  options,
  id,
  ariaLabel,
  disabled,
  dark,
  className,
  triggerClassName,
}: {
  value: string;
  onChange: (value: string) => void;
  options: DropdownOption[];
  id?: string;
  ariaLabel?: string;
  disabled?: boolean;
  /** For the dark top bar. */
  dark?: boolean;
  /** Width and place in the row. The dropdown fills its row by default. */
  className?: string;
  /** Height and corner shape of the control itself. */
  triggerClassName?: string;
}) {
  // As a browser dropdown does: a value that is not in the list shows the first choice.
  const shown = options.some((o) => o.value === value) ? value : (options[0]?.value ?? "");
  return (
    <div className={cn("w-full min-w-0", className)}>
      <Select
        value={shown === "" ? EMPTY : shown}
        onValueChange={(v) => onChange(v === EMPTY ? "" : v)}
        disabled={disabled}
      >
        <SelectTrigger
          id={id}
          aria-label={ariaLabel}
          variant={dark ? "borderless" : "bordered"}
          className={cn(
            "w-full min-w-0",
            dark
              ? "bg-[rgba(38,38,35,0.8)] text-[#FBFAF7] hover:bg-[rgba(52,52,48,0.9)] data-[state=open]:bg-[rgba(52,52,48,0.9)]"
              : "border-input bg-card",
            triggerClassName,
          )}
        />
        <SelectContent>
          {options.map((o, index) => (
            <SelectItem
              key={o.value}
              value={o.value === "" ? EMPTY : o.value}
              index={index}
              disabled={o.disabled}
            >
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
