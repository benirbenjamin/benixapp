import React from 'react';
import { SmartAdSlot } from '../ads/SmartAdSlot';

interface ArticleAdInjectorProps {
  content: string;
  slot?: string;
  className?: string;
  theme?: 'dark' | 'light';
  articleId?: string | number;
}

export const ArticleAdInjector: React.FC<ArticleAdInjectorProps> = ({
  content,
  slot,
  className = '',
  theme = 'light',
  articleId,
}) => {
  if (!content) return null;

  // Split HTML string by paragraph or header closing tags
  const blocks = content.split(/(<\/p>|<\/h2>|<\/h3>|<\/div>)/i).filter(Boolean);

  // If content is very short, display single block with top and bottom ads
  if (blocks.length <= 4) {
    return (
      <div className={`article-content space-y-6 ${className}`}>
        <SmartAdSlot slot={slot} format="auto" className="my-6" theme={theme} label="Sponsored" articleId={articleId} />
        <div dangerouslySetInnerHTML={{ __html: content }} />
        <SmartAdSlot slot={slot} format="auto" className="my-6" theme={theme} label="Sponsored" articleId={articleId} />
      </div>
    );
  }

  // Recombine blocks and inject ads after 2nd block, 5th block, and 8th block
  const elements: React.ReactNode[] = [];
  let currentHtml = '';
  let blockCounter = 0;

  for (let i = 0; i < blocks.length; i++) {
    currentHtml += blocks[i];

    // Every closing tag completes a content block
    if (/^<\/(p|h2|h3|div)>$/i.test(blocks[i])) {
      blockCounter++;

      elements.push(
        <div
          key={`block-${i}`}
          dangerouslySetInnerHTML={{ __html: currentHtml }}
        />
      );
      currentHtml = '';

      // Inject ads after block 2, block 5, block 8
      if (blockCounter === 2 || blockCounter === 5 || blockCounter === 8) {
        elements.push(
          <div key={`ad-inj-${blockCounter}`} className="my-8 flex justify-center w-full">
            <SmartAdSlot slot={slot} format="auto" className="w-full max-w-3xl" theme={theme} label="Sponsored" articleId={articleId} />
          </div>
        );
      }
    }
  }

  // Append any remaining HTML
  if (currentHtml.trim()) {
    elements.push(
      <div
        key="block-remaining"
        dangerouslySetInnerHTML={{ __html: currentHtml }}
      />
    );
  }

  return (
    <div className={`article-content space-y-6 ${className}`}>
      {/* Top Article Ad */}
      <SmartAdSlot slot={slot} format="auto" className="my-6 w-full" theme={theme} label="Sponsored" articleId={articleId} />

      {elements}

      {/* Bottom Article Ad */}
      <SmartAdSlot slot={slot} format="auto" className="my-6 w-full" theme={theme} label="Sponsored" articleId={articleId} />
    </div>
  );
};
