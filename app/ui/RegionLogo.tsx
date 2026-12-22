export default function RegionLogo({ logo }: { logo: string }) {
    return <span className="region-logo" aria-hidden="true">
        {logo?.startsWith('/') || /^https:\/\//i.test(logo)
            ? <img src={logo} alt="" loading="lazy" referrerPolicy="no-referrer" onError={(event) => { event.currentTarget.src = '/region-logos/world.svg'; }} />
            : logo}
    </span>;
}
