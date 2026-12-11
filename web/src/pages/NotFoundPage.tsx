import { Link } from "react-router-dom";
import { ArrowRightIcon, SearchIcon } from "../components/icons";
import { EmptyState, PageHeader } from "../components/ui";

export function NotFoundPage({ forbidden = false }: { forbidden?: boolean }) {
  return (
    <>
      <PageHeader title={forbidden ? "Not available for your role" : "Page not found"} />
      <EmptyState
        icon={<SearchIcon size={26} />}
        title={forbidden ? "Only Administrators can open this page." : "There is no page at this address."}
        action={
          <Link to="/" className="button-secondary button-small">
            Go to the overview <ArrowRightIcon size={16} />
          </Link>
        }
      >
        {forbidden ? "Ask an Administrator if you need it." : "Check the address, or use the menu."}
      </EmptyState>
    </>
  );
}
