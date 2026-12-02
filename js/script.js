/* ========================================
   Dylan Silver - dylansilver.org
   Main JavaScript File
   ======================================== */

// ========== DOCUMENT READY ==========

document.addEventListener('DOMContentLoaded', function() {
    initializeNavigation();
    initializeScrollBehavior();
    initializeContactForm();
    initializeSubscribeForm();
    initializeHamburgerMenu();
    initializeScrollHighlight();
    initializeSkillPills();
    initializeHeroVideo();
    initializeClickableCards();
    initializeCopyLinks();
});

function initializeClickableCards() {
    document.querySelectorAll('.service-card, .resource-card').forEach(card => {
        const link = card.querySelector('.link-arrow, a[href]');
        if (!link) return;
        card.classList.add('is-clickable');
        card.addEventListener('click', (e) => {
            // Native link/button clicks always pass through (preserves
            // cmd/ctrl/middle-click new-tab behavior on the actual link).
            if (e.target.closest('a, button')) return;

            // Only navigate from a body click when the card is in its
            // highlighted state.
            // Touch devices (no real hover): require .in-view only — iOS Safari
            // briefly applies :hover on tap, which would otherwise bypass this.
            // Hover-capable devices (desktop): require :hover.
            const hasRealHover = window.matchMedia('(hover: hover)').matches;
            const isHighlighted = hasRealHover
                ? card.matches(':hover')
                : card.classList.contains('in-view');
            if (!isHighlighted) return;

            const href = link.getAttribute('href');
            if (!href) return;
            if (link.target === '_blank') {
                window.open(href, '_blank', 'noopener');
            } else {
                window.location.href = href;
            }
        });
    });
}

function initializeSubscribeForm() {
    const form = document.getElementById('subscribe-form');
    if (!form) return;
    const status = document.getElementById('subscribe-status');
    const submitBtn = form.querySelector('button[type="submit"]');

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = form.elements['name'].value.trim();
        const email = form.elements['email'].value.trim();
        if (!email) return;

        submitBtn.disabled = true;
        const original = submitBtn.textContent;
        submitBtn.textContent = 'Subscribing...';
        if (status) { status.textContent = ''; status.style.color = ''; }

        try {
            const res = await fetch('/api/subscribe', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, email }),
            });
            const data = await res.json();
            if (res.ok && data.success) {
                if (status) { status.textContent = '✓ Subscribed! Check your inbox for updates.'; status.style.color = '#10b981'; }
                form.reset();
            } else {
                if (status) { status.textContent = data.message || 'Could not subscribe. Please try again.'; status.style.color = '#ef4444'; }
            }
        } catch (err) {
            if (status) { status.textContent = 'Network error. Please try again.'; status.style.color = '#ef4444'; }
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = original;
        }
    });
}

function initializeHeroVideo() {
    const video = document.querySelector('.hero-video-bg');
    if (video) video.playbackRate = 4;
}

// ========== NAVIGATION ==========

function initializeNavigation() {
    const navLinks = document.querySelectorAll('.nav-links a');
    const currentPage = getCurrentPage();

    navLinks.forEach(link => {
        const href = link.getAttribute('href');

        const hrefPage = (href || '').split('#')[0].split('/').pop();
        const normalizedHref = hrefPage && !hrefPage.includes('.')
            ? hrefPage + '.html'
            : hrefPage;

        if (normalizedHref === currentPage || (currentPage === 'index.html' && (href === 'index.html' || href === '/'))) {
            link.classList.add('active');
        } else {
            link.classList.remove('active');
        }
    });
}

function getCurrentPage() {
    const path = window.location.pathname;
    let page = path.substring(path.lastIndexOf('/') + 1);
    if (!page) return 'index.html';
    if (!page.includes('.')) return page + '.html';
    return page;
}

// ========== SCROLL BEHAVIOR ==========

function initializeScrollBehavior() {
    // Smooth scroll behavior is handled by CSS scroll-behavior: smooth

    // Add scroll event listener for navbar shadow
    window.addEventListener('scroll', function() {
        const navbar = document.querySelector('.navbar');
        if (window.scrollY > 50) {
            navbar.style.boxShadow = '0 4px 12px rgba(0,0,0,0.1)';
        } else {
            navbar.style.boxShadow = '0 2px 4px rgba(0,0,0,0.05)';
        }
    });
}

// ========== CROSS-PAGE ANCHOR SCROLL ==========
// On page load, if URL has a hash, scroll to top first then smoothly scroll to target
if (window.location.hash) {
    const target = document.querySelector(window.location.hash);
    if (target) {
        window.scrollTo(0, 0);
        setTimeout(() => {
            target.scrollIntoView({ behavior: 'smooth' });
        }, 100);
    }
}

// ========== SCROLL HIGHLIGHT ==========
//
// Mobile (<=768px): a single box at a time gets `.in-view` — whichever
//   one is closest to the vertical center of the viewport. This mirrors
//   the desktop behavior where only one box can be hovered at once.
// Desktop (>=769px): no scroll highlight; CSS :hover handles it.

let scrollHighlightHandler = null;

function initializeScrollHighlight() {
    const isMobile = window.innerWidth <= 768;

    // Select all box elements that should get the scroll highlight on mobile.
    // Keep this list in sync with the matching @media (max-width: 768px)
    // selector list in css/style.css.
    const boxSelectors = [
        '.service-card',
        '.credential-link',
        '.credential-btn',
        '.credential-item',
        '.expertise-item',
        '.disclosure-item',
        '.why-card',
        '.resource-card',
        '.podcast-card',
        '.philosophy-card',
        '.expertise-block',
        '.project-card',
        '.github-card',
        '.contact-method',
        '.area-card',
        '.faq-item',
        '.bio-card',
        '.intro-card',
        '.service-block'
    ];

    const allBoxes = document.querySelectorAll(boxSelectors.join(', '));
    if (allBoxes.length === 0) return;

    // Tear down any previous scroll handler before re-installing
    if (scrollHighlightHandler) {
        window.removeEventListener('scroll', scrollHighlightHandler);
        scrollHighlightHandler = null;
    }

    if (!isMobile) {
        // Desktop: no scroll highlight, hover only. Clear any leftover state.
        allBoxes.forEach(box => box.classList.remove('in-view'));
        return;
    }

    // Mobile: highlight the single box whose center is closest to the
    // viewport center. As the user scrolls, the highlight transfers from
    // one box to the next so only one is ever highlighted at a time.
    let ticking = false;

    function updateHighlight() {
        ticking = false;
        const vh = window.innerHeight;
        const viewportCenter = vh / 2;

        let bestBox = null;
        let bestDistance = Infinity;

        allBoxes.forEach(box => {
            const rect = box.getBoundingClientRect();
            // Skip boxes that are fully off-screen
            if (rect.bottom <= 0 || rect.top >= vh) return;

            const boxCenter = rect.top + rect.height / 2;
            const distance = Math.abs(boxCenter - viewportCenter);
            if (distance < bestDistance) {
                bestDistance = distance;
                bestBox = box;
            }
        });

        allBoxes.forEach(box => {
            box.classList.toggle('in-view', box === bestBox);
        });
    }

    scrollHighlightHandler = function () {
        if (!ticking) {
            window.requestAnimationFrame(updateHighlight);
            ticking = true;
        }
    };

    window.addEventListener('scroll', scrollHighlightHandler, { passive: true });
    // Set the initial highlight on load
    updateHighlight();
}

// Re-initialize on window resize (handles desktop <-> mobile crossover)
window.addEventListener('resize', () => {
    initializeScrollHighlight();
});

// ========== SKILL PILLS (Projects page) ==========
//
// Each .skill button has a data-info attribute. Clicking a pill toggles
// its description in the #skill-info panel below the grid. Clicking the
// same pill again (or pressing Escape) closes the panel.

function initializeSkillPills() {
    const pills = document.querySelectorAll('.skill[data-info]');
    const infoPanel = document.getElementById('skill-info');
    if (pills.length === 0 || !infoPanel) return;

    function closePanel() {
        infoPanel.hidden = true;
        infoPanel.innerHTML = '';
        pills.forEach(p => {
            p.classList.remove('is-active');
            p.setAttribute('aria-expanded', 'false');
        });
    }

    function openPanel(pill) {
        const label = pill.textContent.trim();
        const info = pill.getAttribute('data-info') || '';
        infoPanel.innerHTML = '<strong>' + label + '</strong>' + info;
        infoPanel.hidden = false;
        pills.forEach(p => {
            const active = p === pill;
            p.classList.toggle('is-active', active);
            p.setAttribute('aria-expanded', active ? 'true' : 'false');
        });
    }

    pills.forEach(pill => {
        pill.setAttribute('aria-expanded', 'false');
        pill.setAttribute('aria-controls', 'skill-info');
        pill.addEventListener('click', () => {
            if (pill.classList.contains('is-active')) {
                closePanel();
            } else {
                openPanel(pill);
            }
        });
    });

    // Press Escape to close the panel
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !infoPanel.hidden) {
            closePanel();
        }
    });
}

// ========== HAMBURGER MENU ==========

function initializeHamburgerMenu() {
    const hamburger = document.getElementById('hamburger-menu');
    const navMenu = document.getElementById('nav-menu');
    const navLinks = document.querySelectorAll('.nav-links a');

    if (hamburger && navMenu) {
        const setMenuOpen = function(open) {
            hamburger.classList.toggle('active', open);
            navMenu.classList.toggle('active', open);
            hamburger.setAttribute('aria-expanded', open ? 'true' : 'false');
        };

        hamburger.setAttribute('aria-expanded', 'false');
        if (!hamburger.hasAttribute('aria-controls')) {
            hamburger.setAttribute('aria-controls', 'nav-menu');
        }

        // Toggle menu when hamburger is clicked
        hamburger.addEventListener('click', function() {
            setMenuOpen(!navMenu.classList.contains('active'));
        });

        // Close menu when a nav link is clicked
        navLinks.forEach(link => {
            link.addEventListener('click', function() {
                setMenuOpen(false);
            });
        });

        // Close menu when clicking outside
        document.addEventListener('click', function(event) {
            const isClickInsideNav = hamburger.contains(event.target) || navMenu.contains(event.target);
            if (!isClickInsideNav && navMenu.classList.contains('active')) {
                setMenuOpen(false);
            }
        });
    }
}

// ========== NOTIFICATIONS ==========

function showNotification(message, type = 'success') {
    const notification = document.createElement('div');
    notification.style.cssText = `
        position: fixed;
        top: 20px;
        right: 20px;
        padding: 16px 24px;
        border-radius: 8px;
        font-size: 16px;
        font-weight: 500;
        max-width: 400px;
        z-index: 10000;
        animation: slideIn 0.3s ease-out;
        box-shadow: 0 4px 12px rgba(0,0,0,0.15);
    `;

    if (type === 'success') {
        notification.style.backgroundColor = '#10b981';
        notification.style.color = 'white';
    } else {
        notification.style.backgroundColor = '#ef4444';
        notification.style.color = 'white';
    }

    notification.textContent = message;
    document.body.appendChild(notification);

    // Add animation
    const style = document.createElement('style');
    if (!document.querySelector('style[data-notification]')) {
        style.setAttribute('data-notification', 'true');
        style.textContent = `
            @keyframes slideIn {
                from {
                    transform: translateX(400px);
                    opacity: 0;
                }
                to {
                    transform: translateX(0);
                    opacity: 1;
                }
            }
        `;
        document.head.appendChild(style);
    }

    // Remove after 4 seconds
    setTimeout(() => {
        notification.style.animation = 'slideIn 0.3s ease-out reverse';
        setTimeout(() => notification.remove(), 300);
    }, 4000);
}

// ========== CONTACT FORM ==========

function initializeContactForm() {
    const form = document.getElementById('contact-form');

    if (form) {
        form.addEventListener('submit', async function(e) {
            e.preventDefault();

            // Get form data
            const formData = {
                name: document.getElementById('name').value,
                email: document.getElementById('email').value,
                phone: document.getElementById('phone').value,
                subject: document.getElementById('subject').value,
                message: document.getElementById('message').value,
                consent: document.getElementById('consent').checked
            };

            // Validate
            if (!validateContactForm(formData)) {
                return;
            }

            // Show loading state
            const submitButton = form.querySelector('button[type="submit"]');
            const originalText = submitButton.textContent;
            submitButton.textContent = 'Sending...';
            submitButton.disabled = true;

            try {
                // Send to serverless function
                const response = await fetch('/api/send-email', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify(formData)
                });

                const result = await response.json();

                if (response.ok && result.success) {
                    showNotification('✅ Message sent successfully! We\'ll be in touch soon.', 'success');
                    form.reset();
                } else {
                    showNotification('❌ Error sending message: ' + (result.message || 'Unknown error'), 'error');
                }
            } catch (error) {
                console.error('Form submission error:', error);
                showNotification('❌ Error sending message. Please try again.', 'error');
            } finally {
                submitButton.textContent = originalText;
                submitButton.disabled = false;
            }
        });
    }
}

// ========== UTILITY FUNCTIONS ==========

// Smooth scroll to element
function smoothScrollTo(element) {
    element.scrollIntoView({ behavior: 'smooth' });
}

// Add animation classes on scroll
function observeElements() {
    const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                entry.target.classList.add('in-view');
                observer.unobserve(entry.target);
            }
        });
    });

    document.querySelectorAll('.service-card, .credential, .faq-item').forEach(el => {
        observer.observe(el);
    });
}

// ========== FORM VALIDATION ==========

function validateContactForm(formData) {
    if (!formData.name || formData.name.trim() === '') {
        alert('Please enter your name');
        return false;
    }

    if (!formData.email || !isValidEmail(formData.email)) {
        alert('Please enter a valid email address');
        return false;
    }

    if (!formData.subject || formData.subject === '') {
        alert('Please select a subject');
        return false;
    }

    if (!formData.message || formData.message.trim() === '') {
        alert('Please enter a message');
        return false;
    }

    return true;
}

function isValidEmail(email) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
}

// ========== MOBILE MENU (if needed for future expansion) ==========

function initializeMobileMenu() {
    // Add mobile menu functionality here if needed
    // For now, the current nav is responsive via CSS
}

// ========== ANALYTICS & TRACKING ==========

// Add your analytics here (Google Analytics, etc.)
function trackPageView() {
    const page = getCurrentPage();
    // Example: ga('send', 'pageview', '/' + page);
}

// ========== SFR CERTIFICATE MODAL ==========

document.addEventListener('DOMContentLoaded', function () {
    const modal = document.getElementById('sfr-modal');
    if (!modal) return;

    // Close when clicking the backdrop (outside the box)
    modal.addEventListener('click', function (e) {
        if (e.target === modal) {
            modal.classList.remove('is-open');
        }
    });

    // Close on Escape key
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') {
            modal.classList.remove('is-open');
        }
    });
});

// ========== COPY LINK BUTTONS ==========

function initializeCopyLinks() {
    const buttons = document.querySelectorAll('[data-copy-link]');
    if (!buttons.length) return;

    buttons.forEach(function (button) {
        button.addEventListener('click', function () {
            // Resolve against the current page so the clipboard gets a full
            // https:// URL, not the relative path sitting in the attribute.
            const url = new URL(button.dataset.copyLink, window.location.href).href;

            navigator.clipboard.writeText(url).then(function () {
                showNotification('Link copied');
            }).catch(function () {
                // The Clipboard API needs a secure context and can be blocked
                // by permissions. Show the URL so it can still be copied by hand.
                showNotification(url, 'error');
            });
        });
    });
}

// ========== EXPORT FUNCTIONS ==========

window.smoothScrollTo = smoothScrollTo;
window.validateContactForm = validateContactForm;
