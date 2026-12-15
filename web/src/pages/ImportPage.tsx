import { Link } from "react-router-dom";
import { useSession } from "../app/session";
import { ItemFileUpload } from "../components/ItemFileUpload";
import { InfoIcon } from "../components/icons";
import { PageHeader } from "../components/ui";

export function ImportPage() {
  const { session, expire } = useSession();
  return (
    <>
      <PageHeader
        eyebrow="Administration"
        title="Load item file"
        description="Load the item master exported from the old system. Each row is checked against the correction rules, and every change is listed in the row report for Accounts."
      />
      <div className="import-layout">
        <ItemFileUpload token={session.token} onSessionExpired={expire} />
        <aside className="panel panel-note import-help" aria-labelledby="import-help-heading">
          <h2 id="import-help-heading">
            <InfoIcon size={18} /> Good to know
          </h2>
          <ul>
            <li>
              <strong>Safe to repeat.</strong> Items already loaded are left as they are, so loading the same file
              twice creates nothing new.
            </li>
            <li>
              <strong>Nothing is guessed.</strong> Doubtful quantities and conversions are held and listed, never
              saved as stock.
            </li>
            <li>
              <strong>Opening stock waits</strong> for the yard file marked in kilograms or bundles.
            </li>
            <li>
              New items appear in <Link to="/items">Items</Link> as soon as the load finishes.
            </li>
          </ul>
        </aside>
      </div>
    </>
  );
}
