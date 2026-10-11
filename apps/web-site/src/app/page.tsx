import { Nav } from "@/components/nav";
import { Hero } from "@/components/hero";
import { HowItWorks, HonestList, WhatHappensNext } from "@/components/sections";
import { CtaBand, Footer } from "@/components/footer";

export default function Home() {
  return (
    <>
      <Nav />
      <Hero />
      <HowItWorks />
      <HonestList />
      <WhatHappensNext />
      <CtaBand />
      <Footer />
    </>
  );
}
