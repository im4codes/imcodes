export interface KeepAwakeToggleRowProps {
  disabled: boolean;
  checked: boolean;
  active: boolean;
  onChange: (nextValue: boolean) => void;
  t: (key: string) => string;
}

export function KeepAwakeToggleRow({
  disabled,
  checked,
  active,
  onChange,
  t,
}: KeepAwakeToggleRowProps) {
  return (
    <div class="la-subblock">
      <div class="la-readiness-head">
        <label class="la-switch-label">
          <input
            type="checkbox"
            class="la-switch-input"
            data-testid="la-keep-awake-while-near-toggle"
            disabled={disabled}
            checked={checked}
            onChange={(e) => onChange((e.currentTarget as HTMLInputElement).checked)}
          />
          <span>{t('local_automation.keep_awake_while_near_label')}</span>
        </label>
        {active && (
          <span class="la-pill is-online" data-testid="la-keep-awake-active-pill">
            <span class="la-pill-dot is-online" aria-hidden="true" />
            {t('local_automation.keep_awake_active_pill')}
          </span>
        )}
      </div>
      <p class="la-muted">{t('local_automation.keep_awake_while_near_desc')}</p>
    </div>
  );
}
