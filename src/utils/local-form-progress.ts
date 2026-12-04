/** Decorative activity indicator; the button label and live region name the operation. */
export const localFormProgressStyle = `
button[aria-busy="true"]::before {
  content: ""; display: inline-block; width: .9em; height: .9em;
  margin-inline-end: .3em; vertical-align: -.08em;
  border: 2px solid currentColor; border-inline-end-color: transparent; border-radius: 50%;
  animation: local-form-spin .8s linear infinite;
}
@keyframes local-form-spin { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { button[aria-busy="true"]::before { animation: none; } }
`;
