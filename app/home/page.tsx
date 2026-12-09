import Link from "next/link";
import { redirect } from "next/navigation";

import { getSession, hasPortalAccess } from "@/lib/auth/session";
import Ambient from "@/app/_components/Ambient";
import AppHeader from "@/app/_components/AppHeader";

import ConnectionCheckModal from "./ConnectionCheckModal";
import LegalFooter from "@/app/_components/LegalFooter";

/** One drawn icon family: 24px grid, 1.75 stroke, round caps. */
const ICONS: Record<string, React.ReactNode> = {
  dashboard: (
    <>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
      <path d="M7 12l3-3 2.5 2L17 7" />
    </>
  ),
  input: (
    <>
      <rect x="5" y="3.5" width="14" height="17" rx="2" />
      <path d="M9 3.5h6v2.5H9z" />
      <path d="M8.5 11.5l1.75 1.75L13 10.5M8.5 16.5h7" />
    </>
  ),
  admin: (
    <>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </>
  ),
  insights: (
    <>
      <path d="M4 20h16" />
      <path d="M7 16v-4M12 16V8M17 16v-6" />
    </>
  ),
};

const AREAS = [
  {
    href: "/dashboard",
    title: "Live Dashboard",
    description: "In-store TV display of live rotation status, pace, and goals.",
    icon: "dashboard",
  },
  {
    href: "/input",
    title: "Input Screen",
    description: "Run the rotation process for a section, in order.",
    icon: "input",
  },
  {
    href: "/admin",
    title: "Admin Center",
    description: "Manage outlets, sections, goals, hours, and the day.",
    icon: "admin",
  },
  {
    href: "/insights",
    title: "Insights",
    description: "Trends, comparisons and location performance over time.",
    icon: "insights",
  },
];

export default async function HomePage() {
  const session = await getSession();
  if (!session) redirect("/auth/signin");
  if (!hasPortalAccess(session)) redirect("/?error=access_denied");

  return (
    <main className="relative min-h-screen">
      <Ambient />
      <AppHeader current="home" />

      {/* Hero */}
      <section className="relative mx-auto max-w-4xl px-6 pt-8 pb-10 text-center sm:px-10">
        <p className="rise-in eyebrow-light mb-3" style={{ animationDelay: "0s" }}>
          Goodwill Industries of Central Florida
        </p>
        <h1
          className="rise-in page-title text-5xl font-bold sm:text-7xl"
          style={{ animationDelay: "0.05s", textShadow: "0 2px 30px rgba(0,0,0,0.35)" }}
        >
          Outlet <span style={{ color: "#f5c451" }}>Rotation</span>
        </h1>
        <p
          className="rise-in page-sub mx-auto mt-4 max-w-md text-base"
          style={{ animationDelay: "0.1s" }}
        >
          Welcome back, {session.name.split(" ")[0] || "there"}. Choose where
          you&apos;d like to go.
        </p>
      </section>

      {/* Cards */}
      <section className="relative mx-auto max-w-6xl px-6 pt-2 pb-16 sm:px-10">
        <div className="grid gap-6 sm:grid-cols-2 sm:gap-7 lg:grid-cols-4 lg:gap-6">
          {AREAS.map((area, i) => (
            <Link
              key={area.href}
              href={area.href}
              className="rise-in glass glass-gold glass-hover gloss group relative flex flex-col justify-between overflow-hidden p-8"
              style={{ animationDelay: `${0.14 + i * 0.05}s` }}
            >
              <div className="relative">
                <span
                  className="mb-5 flex h-14 w-14 items-center justify-center rounded-2xl"
                  style={{
                    background: "linear-gradient(135deg,#0d2138 0%,#081525 100%)",
                    boxShadow:
                      "inset 0 1px 0 rgba(255,255,255,0.28), inset 0 0 0 1px rgba(255,255,255,0.06), 0 6px 16px -6px rgba(0,0,0,0.6)",
                  }}
                  aria-hidden="true"
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="26"
                    height="26"
                    fill="none"
                    stroke="#ffe08a"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    {ICONS[area.icon]}
                  </svg>
                </span>
                <h2 className="mb-2 text-xl font-semibold" style={{ color: "#ffffff" }}>
                  {area.title}
                </h2>
                <p className="text-sm leading-relaxed" style={{ color: "rgba(226,235,245,0.72)" }}>
                  {area.description}
                </p>
              </div>

              <span className="btn btn-gold btn-md relative mt-8 w-fit">
                Open{" "}
                <span
                  aria-hidden="true"
                  className="transition-transform duration-200 ease-out group-hover:translate-x-0.5"
                >
                  →
                </span>
              </span>
            </Link>
          ))}
        </div>
      </section>

      {/* Footer */}
      <footer className="relative flex flex-col items-center gap-2 px-6 py-6 text-center text-xs sm:px-10">
        <span className="on-dark-soft">
          Outlet Rotation App · Goodwill Industries of Central Florida
        </span>
        <ConnectionCheckModal />
        <LegalFooter className="mt-1" />
      </footer>
    </main>
  );
}
