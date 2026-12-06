import { Fragment } from "react";

function renderCodeSpans(text: string) {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, idx) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
      <code key={idx} className="inline-code">
        {part.slice(1, -1)}
      </code>
    ) : (
      <Fragment key={idx}>{part}</Fragment>
    ),
  );
}

function renderInline(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={idx}>{renderCodeSpans(part.slice(2, -2))}</strong>;
    }
    return <Fragment key={idx}>{renderCodeSpans(part)}</Fragment>;
  });
}

export function SimpleMarkdown({ text }: { text: string }) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  return (
    <div className="md-body">
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("### ") || trimmed.startsWith("## ") || trimmed.startsWith("# ")) {
          const clean = trimmed.replace(/^#{1,3}\s+/, "");
          return (
            <div key={idx} className="md-heading">
              {renderInline(clean)}
            </div>
          );
        }
        if (/^[-*•]\s+/.test(trimmed)) {
          return (
            <div key={idx} className="md-bullet">
              <span className="md-dot" aria-hidden="true" />
              <span>{renderInline(trimmed.replace(/^[-*•]\s+/, ""))}</span>
            </div>
          );
        }
        return (
          <p key={idx} className="md-para">
            {renderInline(trimmed)}
          </p>
        );
      })}
    </div>
  );
}
