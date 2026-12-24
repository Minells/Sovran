import { useId, useState, type ReactNode } from 'react';
import { Icon } from './primitives';

export function SettingsDisclosure({
  title,
  status,
  description,
  warning = false,
  open: controlled,
  onOpenChange,
  children,
}: {
  title: string;
  status?: string;
  description?: string;
  warning?: boolean;
  /** Set together with `onOpenChange` when something else can open it too. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [own, setOwn] = useState(false);
  const open = controlled ?? own;
  // The content mounts the first time it opens, and then stays: a draft in it survives closing.
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const id = useId();

  return (
    <div className="sv-disclosure">
      <button
        type="button"
        className="sv-disclosure__trigger"
        aria-expanded={open}
        aria-controls={id}
        aria-labelledby={status ? `${id}-title ${id}-status` : `${id}-title`}
        aria-describedby={description ? `${id}-description` : undefined}
        onClick={() => (onOpenChange ?? setOwn)(!open)}
      >
        <Icon name={open ? 'chevron-down' : 'chevron-right'} />
        <span className="sv-disclosure__label">
          <span className="sv-disclosure__title" id={`${id}-title`}>
            {title}
          </span>
          {status ? (
            <span
              id={`${id}-status`}
              className={`sv-disclosure__status${warning && !description ? ' sv-disclosure__warning' : ''}`}
            >
              {status}
            </span>
          ) : null}
          {description ? (
            <span
              id={`${id}-description`}
              className={`sv-disclosure__description${warning ? ' sv-disclosure__warning' : ''}`}
            >
              {description}
            </span>
          ) : null}
        </span>
      </button>
      <div id={id} hidden={!open}>
        {mounted ? <div className="sv-disclosure__body">{children}</div> : null}
      </div>
    </div>
  );
}
