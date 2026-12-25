import React from 'react';
import { Helmet } from 'react-helmet-async';

interface SeoHeadProps {
  title?: string;
  description?: string;
  keywords?: string;
  canonicalUrl?: string;
  ogImage?: string;
  type?: 'website' | 'article' | 'profile' | 'video.other' | 'video.movie' | 'video.episode' | 'music.song' | 'product';
  schemaJsonLd?: object;
}

export const SeoHead: React.FC<SeoHeadProps> = ({
  title = 'BenixSpace — NebeluRw Co. Ltd Digital Ecosystem & Portfolio',
  description = 'BenixSpace is the all-in-one digital ecosystem by NebeluRw Co. Ltd: Live Rwandan TV, 24/7 Radio FM, RollDice Games, Benix Pay payment gateway, Benix Cloud hosting, video sharing, and a central Mobile Money wallet.',
  keywords = 'BenixSpace, Benix Space, NebeluRw, Benir Benjamin, Rwanda, Kigali, Live TV, Benix TV, Benix Radio, Radio FM, RollDice, RollDice Arena, Benix Pay, BenixPay, payment gateway, MTN MoMo, Airtel Money, Benix Cloud, BenixCloud, web hosting, cloud hosting, buy views, YouTube views, SMM, social media marketing, video streaming, shorts, creator videos, central wallet, mobile money, Rwanda streaming, Rwandan TV channels, RTV, Kiss FM, online games, dice games, payment processing, developer API, share and earn, video boost, advertising, sponsored ads, digital marketing',
  canonicalUrl,
  ogImage = 'https://i.postimg.cc/85zP6mK2/benix-tv-cover.jpg',
  type = 'website',
  schemaJsonLd
}) => {
  const currentUrl = canonicalUrl || (typeof window !== 'undefined' ? window.location.href : 'https://benix.space');
  const siteTitle = title.includes('NebeluRw') || title.includes('BenixSpace') ? title : `${title} | BenixSpace — NebeluRw Co. Ltd`;
  const resolveAbsolute = (value: string) => {
    if (!value) return value;
    if (/^https?:\/\//i.test(value) || value.startsWith('data:')) return value;
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://benix.space';
    return `${origin}${value.startsWith('/') ? '' : '/'}${value}`;
  };
  const resolvedOgImage = resolveAbsolute(ogImage || 'https://benix.space/og-main.png');

  // Default Organization & Website Schema
  const defaultSchema = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: 'NebeluRw Co. Ltd',
    url: 'https://benix.space',
    logo: resolvedOgImage,
    founder: {
      '@type': 'Person',
      name: 'Benir Benjamin'
    },
    contactPoint: {
      '@type': 'ContactPoint',
      email: 'benirabok@gmail.com',
      telephone: '0783987223',
      contactType: 'customer service'
    }
  };

  return (
    <Helmet>
      <title>{siteTitle}</title>
      <meta name="description" content={description} />
      <meta name="keywords" content={keywords} />
      <link rel="canonical" href={currentUrl} />

      {/* Open Graph Tags */}
      <meta property="og:site_name" content="BenixSpace — NebeluRw Co. Ltd" />
      <meta property="og:title" content={siteTitle} />
      <meta property="og:description" content={description} />
      <meta property="og:type" content={type} />
      <meta property="og:url" content={currentUrl} />
      <meta property="og:image" content={resolvedOgImage} />

      {/* Twitter Cards */}
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:site" content="@benirbenjamin" />
      <meta name="twitter:title" content={siteTitle} />
      <meta name="twitter:description" content={description} />
      <meta name="twitter:image" content={resolvedOgImage} />

      {/* Schema.org JSON-LD Structured Data */}
      <script type="application/ld+json">
        {JSON.stringify(schemaJsonLd || defaultSchema)}
      </script>
    </Helmet>
  );
};
