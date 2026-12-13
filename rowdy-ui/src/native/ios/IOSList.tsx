/**
 * iPhone-style grouped list pieces (the look of the Settings app), used by the
 * native app's notification screens: an inset rounded section with a small
 * grey header and footer, full-width rows with hairline separators inset past
 * the icon, and the green iOS switch.
 */
import { useEffect, type ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import { cn } from "../../lib/utils";

/** System grouped background (iOS systemGroupedBackground). */
export const IOS_GROUPED_BG = "#f2f2f7";

export function IOSPage({ children, className }: { children: ReactNode; className?: string }) {
  // Paint the whole screen grey (overscroll and the space under short lists
  // too), and put the app's background back on the way out.
  useEffect(() => {
    const prev = document.body.style.backgroundColor;
    document.body.style.backgroundColor = IOS_GROUPED_BG;
    return () => {
      document.body.style.backgroundColor = prev;
    };
  }, []);
  return (
    <div className={cn("min-h-full pb-10 pt-2", className)} style={{ backgroundColor: IOS_GROUPED_BG }}>
      <div className="mx-auto max-w-xl">{children}</div>
    </div>
  );
}

export function IOSSection({
  header,
  footer,
  children,
  className,
}: {
  header?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("mt-6 px-4 first:mt-3", className)}>
      {header && (
        <h2 className="mb-1.5 px-4 text-[13px] font-normal uppercase tracking-normal text-[#6d6d72]">{header}</h2>
      )}
      <div className="overflow-hidden rounded-[10px] bg-white">{children}</div>
      {footer && <div className="mt-1.5 px-4 text-[13px] leading-[18px] text-[#6d6d72]">{footer}</div>}
    </section>
  );
}

/** Settings-style rounded square icon: a white glyph on a solid colour. */
export function IOSIcon({ icon: Icon, color }: { icon: LucideIcon; color: string }) {
  return (
    <span
      className="flex h-[29px] w-[29px] shrink-0 items-center justify-center rounded-[7px] text-white"
      style={{ backgroundColor: color }}
      aria-hidden="true"
    >
      <Icon className="h-[18px] w-[18px]" strokeWidth={2.25} />
    </span>
  );
}

/**
 * One row. Separators are drawn on every row but the last, inset to line up
 * with the text (past the icon when there is one), like UITableView.
 */
export function IOSRow({
  icon,
  label,
  detail,
  value,
  accessory,
  chevron,
  onClick,
  tone = "default",
  htmlFor,
  disabled,
}: {
  icon?: ReactNode;
  label: ReactNode;
  /** Smaller grey line under the label. */
  detail?: ReactNode;
  /** Grey text on the right, before the chevron. */
  value?: ReactNode;
  /** Right side control (a switch). */
  accessory?: ReactNode;
  chevron?: boolean;
  onClick?: () => void;
  /** "action" = blue/primary text button row, "destructive" = red text. */
  tone?: "default" | "action" | "destructive";
  htmlFor?: string;
  disabled?: boolean;
}) {
  const content = (
    <>
      {icon && <span className="py-2">{icon}</span>}
      <span className="flex min-h-[44px] min-w-0 flex-1 items-center gap-3 border-b-[0.5px] border-[#c6c6c8] py-2.5 pr-4 group-last:border-b-0">
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block text-[17px] leading-[22px]",
              tone === "action" && "text-primary",
              tone === "destructive" && "text-[#ff3b30]",
              tone === "default" && "text-black",
              tone !== "default" && !icon && "text-center"
            )}
          >
            {label}
          </span>
          {detail && <span className="mt-0.5 block text-[13px] leading-[18px] text-[#8e8e93]">{detail}</span>}
        </span>
        {value && <span className="shrink-0 text-[17px] text-[#8e8e93]">{value}</span>}
        {accessory}
        {chevron && <ChevronRight className="h-[18px] w-[18px] shrink-0 text-[#c4c4c7]" strokeWidth={2.5} aria-hidden="true" />}
      </span>
    </>
  );
  const rowClass = cn(
    "group flex w-full items-center gap-3 pl-4 text-left",
    (onClick || htmlFor) && !disabled && "active:bg-[#d1d1d6]",
    disabled && "opacity-50"
  );
  if (htmlFor) {
    return (
      <label htmlFor={htmlFor} className={rowClass}>
        {content}
      </label>
    );
  }
  if (onClick) {
    return (
      <button type="button" className={rowClass} onClick={onClick} disabled={disabled}>
        {content}
      </button>
    );
  }
  return <div className={rowClass}>{content}</div>;
}

/** The iOS switch: 51×31, green when on. */
export function IOSSwitch({
  checked,
  onChange,
  disabled,
  id,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  id?: string;
  label: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
      className={cn(
        "relative inline-flex h-[31px] w-[51px] shrink-0 items-center rounded-full transition-colors duration-200 disabled:opacity-50",
        checked ? "bg-[#34c759]" : "bg-[#e9e9ea]"
      )}
    >
      <span
        className={cn(
          "inline-block h-[27px] w-[27px] rounded-full bg-white shadow-[0_3px_8px_rgba(0,0,0,0.15),0_1px_1px_rgba(0,0,0,0.16)] transition-transform duration-200",
          checked ? "translate-x-[22px]" : "translate-x-[2px]"
        )}
      />
    </button>
  );
}
