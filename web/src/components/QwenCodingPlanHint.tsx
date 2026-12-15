import { useTranslation } from "react-i18next";

interface Props {
  selected: boolean;
}

export function QwenCodingPlanHint({ selected }: Props) {
  const { t } = useTranslation();

  return (
    <div
      style={{
        marginTop: 8,
        padding: "10px 12px",
        borderRadius: 6,
        border: "1px solid var(--light-border, rgba(56, 189, 248, 0.35))",
        background: "var(--light-bg-active, rgba(255, 255, 255, 0.04))",
        fontSize: 12,
        lineHeight: 1.5,
        color: "var(--light-info, #bfdbfe)",
      }}
    >
      <div>{t("new_session.qwen_provider_hint")}</div>
      {selected && (
        <div style={{ marginTop: 6, color: "var(--light-text, #dbeafe)" }}>
          {t("new_session.qwen_provider_selected_hint")}
        </div>
      )}
    </div>
  );
}
