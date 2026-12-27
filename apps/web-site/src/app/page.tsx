import { Nav } from "@/components/nav";
import { Hero } from "@/components/hero";
import {
  HowItWorks,
  ProductShowcase,
  HonestList,
  WhatHappensNext,
} from "@/components/sections";
import { CtaBand, Footer } from "@/components/footer";

export default function Home() {
  return (
    <>
      <Nav />
      <Hero />
      <HowItWorks />
      <ProductShowcase />
      <HonestList />
      <WhatHappensNext />
      <CtaBand />
      <Footer />
    </>
  );
}
