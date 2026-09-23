import { Nav } from "@/components/nav";
import { Hero } from "@/components/hero";
import { ArtifactCarousel } from "@/components/artifact-carousel";
import { HowItWorks, WhatYouGet, HonestList } from "@/components/sections";
import { Pricing } from "@/components/pricing";
import { Faq } from "@/components/faq";
import { CtaBand, Footer } from "@/components/footer";

export default function Home() {
  return (
    <>
      <Nav />
      <Hero />
      <section className="block" id="artifact">
        <div className="wrap">
          <div className="eyebrow">The proof</div>
          <h2>What lands on your PR</h2>
          <p className="lead">Real output, rendered the way your team reads it.</p>
          <ArtifactCarousel />
          <p className="caption">An actual Boop review. Nothing staged.</p>
        </div>
      </section>
      <HowItWorks />
      <WhatYouGet />
      <HonestList />
      <Pricing />
      <Faq />
      <CtaBand />
      <Footer />
    </>
  );
}
