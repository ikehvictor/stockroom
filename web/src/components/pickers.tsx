import { useEffect, useId, useState } from "react";
import { fetchItems, type ItemSummary, type SessionSite, type StockLocation } from "../lib/api";

const KIND_LABEL: Record<SessionSite["kind"], string> = { YARD: "Yard", SHOWROOM: "Showroom", TRANSIT: "In transit" };

/** Chooses a site by name. `kinds` limits the list, e.g. yards only for a reservation. */
export function SiteSelect(props: {
  label: string;
  sites: SessionSite[];
  value: string;
  onChange: (siteId: string) => void;
  kinds?: SessionSite["kind"][];
  exclude?: string;
  required?: boolean;
  disabled?: boolean;
}) {
  const options = props.sites.filter(
    (s) => s.kind !== "TRANSIT" && (!props.kinds || props.kinds.includes(s.kind)) && s.id !== props.exclude,
  );
  return (
    <label className="field">
      <span>{props.label}</span>
      <select
        value={props.value}
        required={props.required}
        disabled={props.disabled}
        onChange={(e) => props.onChange(e.target.value)}
      >
        <option value="">Choose a site</option>
        {options.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name} ({KIND_LABEL[s.kind]})
          </option>
        ))}
      </select>
    </label>
  );
}

/** Chooses a location (bay, rack) inside the chosen site. */
export function LocationSelect(props: {
  label: string;
  locations: StockLocation[];
  value: string;
  onChange: (locationId: string) => void;
  required?: boolean;
  disabled?: boolean;
  /** Text for the empty choice; when not required, leaving it means the site's MAIN location. */
  emptyLabel?: string;
}) {
  return (
    <label className="field">
      <span>{props.label}</span>
      <select
        value={props.value}
        required={props.required}
        disabled={props.disabled || props.locations.length === 0}
        onChange={(e) => props.onChange(e.target.value)}
      >
        <option value="">{props.locations.length === 0 ? "Choose a site first" : (props.emptyLabel ?? "Choose a location")}</option>
        {props.locations.map((l) => (
          <option key={l.id} value={l.id}>
            {l.code}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Finds an item by code or name as you type, then lets you pick it. */
export function ItemSearchSelect(props: {
  label: string;
  token: string;
  value: ItemSummary | null;
  onChange: (item: ItemSummary | null) => void;
  required?: boolean;
  disabled?: boolean;
}) {
  const listId = useId();
  const label = (i: ItemSummary) => `${i.code} · ${i.name}`;
  const [text, setText] = useState(props.value ? label(props.value) : "");
  const [found, setFound] = useState<ItemSummary[]>([]);
  // When the screen changes the chosen item itself (for example clears it after saving),
  // show that instead of what was last typed. Changes this box made are left alone.
  const valueId = props.value?.id ?? null;
  const [seenId, setSeenId] = useState(valueId);
  const [emittedId, setEmittedId] = useState(valueId);
  if (valueId !== seenId) {
    setSeenId(valueId);
    if (valueId !== emittedId) {
      setEmittedId(valueId);
      setText(props.value ? label(props.value) : "");
    }
  }

  useEffect(() => {
    const search = text.trim();
    if (search.length < 2 || (props.value && text === `${props.value.code} · ${props.value.name}`)) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      fetchItems(props.token, { search, limit: 20 }, ctrl.signal).then(
        (page) => setFound(page.items.filter((i) => i.active)),
        () => undefined,
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [text, props.token, props.value]);

  return (
    <label className="field">
      <span>{props.label}</span>
      <input
        list={listId}
        value={text}
        required={props.required}
        disabled={props.disabled}
        placeholder="Type a code or name, e.g. TMT 12"
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          const picked = found.find((i) => label(i) === next) ?? null;
          setEmittedId(picked?.id ?? null);
          props.onChange(picked);
        }}
      />
      <datalist id={listId}>
        {found.map((i) => (
          <option key={i.id} value={`${i.code} · ${i.name}`}>
            {i.baseUnit}
          </option>
        ))}
      </datalist>
    </label>
  );
}
