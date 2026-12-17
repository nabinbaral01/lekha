import { useFmt } from '../lib/prefs';

export interface HeadName { code: string; activityNo: string; nameNe: string; nameEn: string }

/** खर्च/आम्दानी शीर्षक of a voucher, one per line: "बाबाकुटी शौचालय निर्माण (३११११/६)". Internal codes such as TDS are left out. */
export function HeadNames({ heads }: { heads: HeadName[] }) {
  const { digits, name } = useFmt();
  return (
    <>
      {heads.map((h, i) => (
        <div key={i}>
          {name(h)}
          {/^\d+$/.test(h.code) && <span className="text-subtle print:text-inherit"> ({digits(`${h.code}${h.activityNo ? `/${h.activityNo}` : ''}`)})</span>}
        </div>
      ))}
    </>
  );
}
