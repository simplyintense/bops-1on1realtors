"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  Activity,
  BarChart,
  Bell,
  Bot,
  Briefcase,
  Building2,
  Cable,
  ChevronDown,
  ClipboardList,
  FileText,
  Globe,
  GitCompareArrows,
  GraduationCap,
  Home,
  ImageDown,
  LayoutDashboard,
  LayoutGrid,
  ListChecks,
  LogOut,
  Mail,
  MessageSquare,
  Newspaper,
  Plus,
  Scale,
  Search,
  Send,
  Settings,
  Shield,
  Sparkles,
  User,
  UserCog,
  Users,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import type { CrmRole } from "./crm-role.ts";
import { navTourId } from "./staff-pages.ts";
import {
  AI_DESK_GROUP,
  CRM_BACK_TO_SITE,
  CRM_GROUPS_OPEN_BY_DEFAULT,
  visibleDeskLinks,
  LOGOUT,
  crmHref,
  crmSidebar,
  deskGroupCurrent,
  isCurrentPage,
  portalHeader,
  type CrmIcon,
  type CrmItem,
} from "./sidebar-model.ts";

/**
 * The staff desk's left sidebar, copied from the 1on1 CRM's staff sidebar (UnifiedSidebar.tsx): the same header, links, order,
 * icons, groups and footer, with the same class names. The CRM's links are same-tab anchors to the CRM's domain. The AI Desk
 * group (after the top links, before the CRM groups) is the desk's own pages: same-tab client links to this origin, with
 * data-tour for the guided tour. It is collapsible like the CRM groups, and its header takes the CRM's active style when one of
 * its pages is showing. Nothing is fixed or sticky and nothing scrolls on its own: on md+ the sidebar is a plain column in the
 * page's flow beside the content, and the whole page scrolls as one with the browser window, so every link is reachable on a short
 * screen. On a phone the same tree opens in place under a Menu bar (pushing the page down), not as an overlay drawer. The class
 * names are the CRM's; the colour utilities are pinned inside .realty-theme (realty-theme.css).
 */

const ICONS: Record<CrmIcon, LucideIcon> = {
  Shield,
  LayoutDashboard,
  Scale,
  Search,
  Briefcase,
  Users,
  Plus,
  UsersRound,
  Home,
  Building2,
  MessageSquare,
  ListChecks,
  ClipboardList,
  Mail,
  Settings,
  UserCog,
  Send,
  BarChart,
  Activity,
  Sparkles,
  ImageDown,
  Cable,
  User,
  LogOut,
  LayoutGrid,
  GitCompareArrows,
  FileText,
  Globe,
  Newspaper,
  Bell,
  GraduationCap,
  Bot,
};

const LINK = "flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground";
const LINK_ACTIVE = "flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-sm font-medium bg-primary text-primary-foreground";
const GROUP_TRIGGER = "flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-sm font-medium w-full text-muted-foreground hover:bg-muted hover:text-foreground";
const SUB_LINK = "flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-sm text-muted-foreground hover:bg-muted hover:text-foreground";
/** A group header whose page is in the group: the CRM's open/active header style. */
const GROUP_TRIGGER_CURRENT = "flex items-center gap-3 px-3 py-2 rounded-lg transition-colors text-sm font-medium w-full bg-muted text-foreground hover:bg-muted hover:text-foreground";
const LOGOUT_LINK = "flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium text-destructive hover:bg-destructive/10 transition-colors w-full";

export function StaffSidebar({ role, owner, teacher = false }: { role: CrmRole; owner: boolean; teacher?: boolean }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(CRM_GROUPS_OPEN_BY_DEFAULT.map((label) => [label, true])),
  );
  const header = portalHeader(role);
  const side = crmSidebar(role);
  const deskCurrent = deskGroupCurrent(pathname);
  const deskOpen = openGroups[AI_DESK_GROUP.label] ?? deskCurrent;
  const DeskIcon = ICONS[AI_DESK_GROUP.icon];

  // Escape closes the phone menu. Only listens while it is open.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <>
      <div className="rt-header flex justify-end px-4 py-3 md:hidden">
        <button type="button" className="rt-chip" aria-expanded={open} aria-controls="staff-sidebar" onClick={() => setOpen((v) => !v)}>
          {open ? "Close menu" : "Menu"}
        </button>
      </div>
      <aside
        id="staff-sidebar"
        className={`w-full md:w-64 md:shrink-0 bg-background border-b md:border-b-0 md:border-r border-border flex-col ${open ? "flex" : "hidden md:flex"}`}
      >
        <div className="p-6 border-b border-border">
          <h1 className="text-xl font-bold">{header.title}</h1>
          <p className="text-sm text-muted-foreground mt-1">{header.subtitle}</p>
        </div>

        <nav className="p-4 space-y-1" onClick={(e) => { if ((e.target as HTMLElement).closest("a")) setOpen(false); }}>
          {side.top.map((item) => (
            <CrmNavLink key={item.to} item={item} />
          ))}

          <div className="space-y-1">
            <button
              type="button"
              className={deskCurrent ? GROUP_TRIGGER_CURRENT : GROUP_TRIGGER}
              aria-expanded={deskOpen}
              onClick={() => setOpenGroups((prev) => ({ ...prev, [AI_DESK_GROUP.label]: !deskOpen }))}
            >
              <DeskIcon className="h-5 w-5" />
              <span className="flex-1 text-left">{AI_DESK_GROUP.label}</span>
              <ChevronDown className={`h-4 w-4 transition-transform${deskOpen ? " transform rotate-180" : ""}`} />
            </button>
            {deskOpen ? (
              <div className="space-y-1 pl-4">
                {visibleDeskLinks(owner || teacher).map((link) => {
                  const current = isCurrentPage(link.href, pathname);
                  const LinkIcon = ICONS[link.icon];
                  return (
                    <Link
                      key={link.href}
                      href={link.href}
                      data-tour={navTourId(link.href)}
                      aria-current={current ? "page" : undefined}
                      className={current ? LINK_ACTIVE : SUB_LINK}
                    >
                      <LinkIcon className="h-4 w-4" />
                      <span>{link.label}</span>
                    </Link>
                  );
                })}
              </div>
            ) : null}
          </div>

          {side.groups.map((group) => {
            const isOpen = openGroups[group.label] ?? false; // CRM groups are never the current page on this desk
            const GroupIcon = ICONS[group.icon];
            return (
              <div key={group.label} className="space-y-1">
                <button
                  type="button"
                  className={GROUP_TRIGGER}
                  aria-expanded={isOpen}
                  onClick={() => setOpenGroups((prev) => ({ ...prev, [group.label]: !isOpen }))}
                >
                  <GroupIcon className="h-5 w-5" />
                  <span className="flex-1 text-left">{group.label}</span>
                  <ChevronDown className={`h-4 w-4 transition-transform${isOpen ? " transform rotate-180" : ""}`} />
                </button>
                {isOpen ? (
                  <div className="space-y-1 pl-4">
                    {group.items.map((item) => {
                      const ItemIcon = ICONS[item.icon];
                      return (
                        <a key={item.to} href={crmHref(item.to)} className={SUB_LINK}>
                          <ItemIcon className="h-4 w-4" />
                          <span>{item.label}</span>
                        </a>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </nav>

        <div className="px-4 pb-6 space-y-2 border-t border-border pt-4">
          {side.footer.map((item) => (
            <CrmNavLink key={item.to} item={item} />
          ))}
          <CrmNavLink item={CRM_BACK_TO_SITE} />
          <a href={LOGOUT.href} className={LOGOUT_LINK}>
            <LogOut className="h-5 w-5" />
            <span>{LOGOUT.label}</span>
          </a>
        </div>
      </aside>
    </>
  );
}

/** A top or footer link: a same-tab anchor to the CRM, with the CRM's icon size and classes. */
function CrmNavLink({ item }: { item: CrmItem }) {
  const Icon = ICONS[item.icon];
  return (
    <a href={crmHref(item.to)} className={LINK}>
      <Icon className="h-5 w-5" />
      <span>{item.label}</span>
    </a>
  );
}
