import { Globe, Sparkles, Terminal } from 'lucide-react';
import type { Persona } from '@l2y/shared';

export function BrandMark({ size = 36 }: { size?: number }) {
  return (
    <span className="brand-mark" style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 64 64" fill="none">
        <rect className="brand-mark-tile" x="2" y="2" width="60" height="60" rx="17" />
        <path
          className="brand-mark-side"
          d="M 12.5 19.5 V 38.2 C 12.5 40.6 14 42 16.2 42"
          strokeWidth="4.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          className="brand-mark-two"
          d="M 23.2 25.5 C 23.2 21.8 25.8 19.8 29.2 19.8 C 32.6 19.8 35.1 22.1 35.1 25.4 C 35.1 28.8 32.4 31.4 28.5 35.1 L 22.6 42 H 35.6"
          strokeWidth="4.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          className="brand-mark-side"
          d="M 42.0 25.8 L 46.5 39.2 M 52.0 25.8 L 45.8 44.6 C 45.0 47.0 43.5 48.0 41.5 48.0"
          strokeWidth="4.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

export function Avatar({ persona, size = 34 }: { persona?: Persona; size?: number }) {
  const value = persona?.avatar;
  return (
    <span className="avatar" style={{ width: size, height: size, fontSize: size * 0.46 }} aria-hidden="true">
      {value && /^https?:\/\//i.test(value) ? (
        <img src={value} alt="" referrerPolicy="no-referrer" />
      ) : value === '🐱' ? (
        <svg viewBox="0 0 80 80" fill="none">
          <rect width="80" height="80" fill="#f4ead8" />
          <path
            d="M17 41Q15 26 20 16Q22 12 34 25Q40 23 48 25Q60 13 63 18Q66 25 63 41C75 71 8 72 17 41Z"
            fill="#fffdf9"
            stroke="#4a3b31"
            strokeWidth="2.6"
            strokeLinejoin="round"
          />
          <path d="m21 33 1-11 7 6m23 0 8-5-1 10" fill="#f3b3a6" />
          <path d="M35 25q4 14 14 1-7-2-14-1M17 41q9-14 17-15L21 16q-6 8-4 25" fill="#d5a177" />
          <path d="m21 33 1-11 7 6" fill="#f3b3a6" />
          <path d="M17 41Q15 26 20 16Q22 12 34 25Q40 23 48 25" stroke="#4a3b31" strokeWidth="2.6" strokeLinecap="round" />
          <g fill="#4a3b31">
            <ellipse cx="30" cy="43" rx="2.4" ry="3.5" />
            <ellipse cx="50" cy="43" rx="2.4" ry="3.5" />
          </g>
          <path
            d="M35 48q2 5.5 5 1 3 4.5 5-1M19 46l-7-2m7 7-7 2m50-7 7-2m-7 7 7 2"
            stroke="#4a3b31"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
          <path d="M24 50h4m24 0h4" stroke="#f3b3a6" strokeWidth="3.8" strokeLinecap="round" />
        </svg>
      ) : (
        (value || persona?.name || 'P').slice(0, 2)
      )}
    </span>
  );
}

export function AgentAvatar({ agent, persona, size = 28 }: { agent: string; persona?: Persona; size?: number }) {
  if (agent === 'personal') {
    return <Avatar persona={persona} size={size} />;
  }
  const iconSize = Math.max(13, Math.round(size * 0.52));
  const dataAgent = agent === 'codex' ? 'codex' : agent === 'external' ? 'external' : 'agy';
  return (
    <span
      className="agent-badge-icon"
      data-agent={dataAgent}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {agent === 'codex' ? <Terminal size={iconSize} /> : agent === 'external' ? <Globe size={iconSize} /> : <Sparkles size={iconSize} />}
    </span>
  );
}
