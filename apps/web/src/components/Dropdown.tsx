import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { MotionConfig } from "motion/react";

export interface DropdownOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/**
 * The kit's Select reads "" as "nothing picked", and "No campaign" is a real choice whose value is "".
 * So every value goes to the kit behind a mark, and comes back without it.
 */
const toKit = (value: string) => `v:${value}`;
const fromKit = (value: string) => value.slice(2);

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
  showFullOptions,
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
  /** Keep even long workspace names readable in the open menu on a phone. */
  showFullOptions?: boolean;
}) {
  // As a browser dropdown does: a value that is not in the list shows the first choice.
  const shown = options.some((o) => o.value === value) ? value : (options[0]?.value ?? "");
  return (
    <MotionConfig reducedMotion="user">
    <div className={cn("w-full min-w-0", className)}>
      <Select
        value={toKit(shown)}
        onValueChange={(v) => onChange(fromKit(v))}
        disabled={disabled}
      >
        <SelectTrigger
          id={id}
          aria-label={ariaLabel}
          title={showFullOptions ? options.find((o) => o.value === shown)?.label : undefined}
          variant={dark ? "borderless" : "bordered"}
          className={cn(
            "w-full min-w-0",
            dark
              ? "bg-[rgba(38,38,35,0.8)] text-[#FBFAF7] hover:bg-[rgba(52,52,48,0.9)] data-[state=open]:bg-[rgba(52,52,48,0.9)]"
              : "border-input bg-card",
            triggerClassName,
          )}
        />
        <SelectContent className={showFullOptions ? "max-w-[calc(100vw-2rem)]" : undefined}>
          {options.map((o, index) => (
            <SelectItem
              key={o.value}
              value={toKit(o.value)}
              index={index}
              disabled={o.disabled}
              className={showFullOptions ? "h-auto min-h-11 [&_.truncate]:whitespace-normal [&_.truncate]:[overflow-wrap:anywhere]" : undefined}
            >
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
    </MotionConfig>
  );
}
