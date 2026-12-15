# A photographer’s brief for a 4:5 ad

Decide what a person should notice in one second. Give the eye one way into the picture and one reason to stay. A believable photograph can still be a poor ad if the viewer remembers the prop and forgets the product.

## Start with the buyer

1. Find a real moment in buyer research and one product fact with a source. Write down what the viewer will see that connects them.
2. Cover the headline. The scene should still suggest the point. Cover the scene. The line should still mean something. If a competitor could swap in its own product unchanged, look for a more specific idea.
3. For HEADLINE, put the concrete word early. Aim for six words or fewer in the headline. Give the subline one supporting fact or consequence. Keep to eight words per line of copy and fourteen in total. Read both aloud. Get approval of exact wording, case and any accent before rendering.
4. Pick a look that fits the evidence. Change viewpoint, crop and light between ideas. Keep the visual reason for the ad. A new background colour alone seldom changes how it reads.

For example, suppose the verified product is a carton of ten individually wrapped tea bags for commuters. Try **Tea for the train** with **Ten individually wrapped bags**. Show the closed carton beside the edge of an open travel bag. The zip leads to the carton. Keep the rest of the bench clear.

## Direct the photograph

Give Nano Banana 3 a short scene in sentences. Name the real surface, a HEX colour related to the packaging, the subject’s position and a visible consequence of the chosen light. Reserve space by describing the uninterrupted surface. Keep the ad copy in its own fields. Papa supplies the camera and light for each look, the reference photo’s role and the quoted label lines. Check the saved lines against the photo first, including punctuation, units and accents.

For both treatments, show the person the saved label lines as text, correct any misread words and wait for their approval of the label before any render. For HEADLINE, do this at copy review and get approval for the ad wording too. WILD has a label review of its own.

For the tea example with `real_surface`, a scene could read like this.

> The closed carton stands low on a pale ash bench, its top below 45% of the frame. The open navy canvas bag (#243B53) at the left edge picks up the blue of the carton. Its zip leads towards the front face. Daylight from the right catches the weave and casts a short shadow left. The upper wall is plain warm grey (#D6D1C9).

Use precise positive descriptions. A long list of unwanted objects can still put those objects into the model’s context. Treat this as a prompting risk, not a guarantee about the model. Keep direct exclusions for hard constraints such as extra lettering, prices and buttons. Describe the empty area alone. Mentioning a later compositing step has caused provider refusals.

| Look | Camera and light | Check the result |
|---|---|---|
| `warm_studio` | 85mm, f/8 at label height. Left window through a scrim, white bounce opposite. | Keep the shaded contour distinct from the warm paper. On curved glass, a broad reflection follows the curve. |
| `colour_block` | 90mm, f/8, slightly above. Small hard source high right. | One crisp cast shadow leads left and stays below the type. The backdrop separates the silhouette from the surface. |
| `real_surface` | 50mm, f/5.6, just above the product. Right window skims the surface. | The surface texture gives scale near the base. The far edge recedes quietly. |
| `phone_photo` | Main camera, 26mm equivalent at f/1.8, left window. | The small sensor gives broad apparent focus. Step back to keep near corners in proportion. |
| `top_down` | 60mm, f/8, sensor parallel to the table. Broad diffusion from the left. | The front lies flat and faces up. Choose this only for products that can lie safely in that position. |

These are directions to a model. Judge visible results. Viewpoint sets perspective. Back up to reduce near-to-far exaggeration, then choose a longer lens for framing. Aperture, focus distance and sensor size affect apparent depth. Keep the whole printed face sharp. Let detail fall away gradually with depth. Objects on the same plane should share focus.

A compact source at twice the distance gives about a quarter of the illumination at the same angle. A large nearby window behaves differently. Its apparent size softens the shadow edge. Look for a tight dark line at the contact point and a cast shadow that spreads away from it. Bounce opens the shade without adding a second hard shadow.

Check what each surface reflects from the camera position. Move the source sideways if its reflection crosses the print. A foil crease breaks the reflection. Matt board shows fibre and a broad change in tone. Clear liquid takes colour through its depth. Keep the reference finish and the true food texture. A serving earns its place only when it shows a verified feature or scale.

## Compose for the feed

- **HEADLINE** keeps real relative sizes. Leave the upper 42% quiet and keep objects below the 45% line. Place the product low on a third. A diagonal or a change in light should lead towards it. Keep that edge out of the type.
- **WILD** uses scale to tell the idea in one picture. Keep the product’s proportions, print and contact with its support. Leave the top fifth quiet. The concept must read without a headline.
- Keep the logo and type together on one tone. Aim for two short, balanced headline lines in the brand’s display face, with a smaller, lighter subline. Accent one word only if it changes how the line reads. A shadow edge through a letter can break the line even on a high-contrast background.
- Papa tries a band from 15% to 42% of the height, then alternatives including a side column. The nominal side inset is 7% of width. Allow at least 3% of height between logo and type and 4% above a measured product. Check the smallest line at phone size even when the house APCA contrast floor of 40 passes.

## Judge twice

**First glance at phone size.** Say what caught your eye, what the product is and what the ad offers. Look for evenly spaced clones, sterile symmetry, equal micro-contrast on every plane, plastic highlights on paper, floating bases, lifted HDR shadows and oversaturated colour. These are prompts for judgement. A single cue cannot establish how an image was made.

**Full size beside the reference.** Follow the light across product, surface and prop. Check the closure, perspective, material, every label line and the edge of each glyph. Check for invented marks. If the image fails, simplify the scene or change the viewpoint. Keep the product clear of scene corrections. Run OCR on the label before placing type and the logo. Avoid extra blur, sharpening or grain. A person chooses the finished draft. The final copies that image.

## Reading and evidence

- Hunter, Biver and Fuqua explain how viewing angle changes direct reflection and how paper scatters light. [Light: Science & Magic, chapter 3](https://booksite.elsevier.com/samplechapters/9780240812250/Chapter_3.pdf)
- A commercial tabletop shoot shows how to stage depth, choose a complementary colour and control reflections with diffusion. [Profoto bottle shoot](https://www.profoto.com/us/en/still-photography/tips-tricks/how-to-photograph-a-perfume-bottle-like-a-pro/ImportedBlogPage)
- Focus changes gradually. Source size affects light fall-off. [Cambridge in Colour on depth of field](https://www.cambridgeincolour.com/tutorials/depth-of-field.htm) and [Jim Kasson on extended sources](https://blog.kasson.com/the-last-word/light-falloff-vs-distance-for-round-sources/)
- Viewers cited smooth materials, colour and overly even arrangements in a study of landscapes, architecture and interiors. Applying those observations to product ads is a working hypothesis. [Frontiers in Artificial Intelligence, 2025](https://www.frontiersin.org/journals/artificial-intelligence/articles/10.3389/frai.2025.1707336/full)
- Google recommends photographer-style briefs, positive framing and explicit reference roles. [Google Cloud Nano Banana 3 prompting guide](https://cloud.google.com/blog/products/ai-machine-learning/ultimate-prompting-guide-for-nano-banana)
