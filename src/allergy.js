// A small model will happily call pad thai fine for someone with a peanut allergy. When a food comes up that often
// carries a saved allergen, the warning is added in code. It can only add caution, never say something is safe.
const FOODS = {
  peanut: /\b(pe(a)?nuts?|pad thai|satay|kung pao|pb ?& ?j|peanut butter|thai (food|place|takeout)|dan dan)\b/i,
  nut: /\b(nuts?|almonds?|cashews?|walnuts?|pecans?|pistachios?|hazelnuts?|pesto|nutella|baklava|marzipan|praline)\b/i,
  shellfish: /\b(shellfish|shrimp|prawns?|crab|lobster|crawfish|paella|gumbo|sushi|seafood)\b/i,
  fish: /\b(fish|salmon|tuna|cod|sushi|anchov\w+|caesar|seafood|worcestershire)\b/i,
  dairy: /\b(dairy|milk|cheese|butter(?!\s*(?:knife|fly))|cream|pizza|ice ?cream|yogurt|latte|alfredo|queso)\b/i,
  gluten: /\b(gluten|wheat|bread|pasta|pizza|beer|bagels?|ramen|noodles|cake|soy sauce)\b/i,
  egg: /\b(eggs?|mayo\w*|aioli|meringue|custard|carbonara|omelet\w*)\b/i,
  soy: /\b(soy|tofu|edamame|miso|tempeh)\b/i,
  sesame: /\b(sesame|tahini|hummus|halva)\b/i,
};
const NAMES = { peanut: /peanuts?/i, nut: /\b(tree ?)?nuts?\b/i, shellfish: /shell ?fish|shrimp/i, fish: /\bfish\b/i, dairy: /dairy|milk|lactose/i, gluten: /gluten|wheat|c(o)?eliac/i, egg: /\beggs?\b/i, soy: /\bsoy/i, sesame: /sesame/i };

export function allergyWarning(question, notes = []) {
  const asked = String(question ?? '');
  for (const note of notes.map(n => String(n ?? ''))) {
    if (!/allerg|c(o)?eliac|intoleran/i.test(note)) continue;
    for (const [allergen, name] of Object.entries(NAMES)) {
      if (name.test(note) && FOODS[allergen].test(asked)) return `Careful: you told me "${note.replace(/\s+/g, ' ').slice(0, 120)}", and that food often has ${allergen === 'nut' ? 'nuts' : allergen}. Check the ingredients.`;
    }
  }
  return '';
}
